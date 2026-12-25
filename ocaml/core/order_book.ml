(* REAL ORDER BOOK, the OCaml side of src/book/orderBook.ts: same rules, same outputs, another structure.

   Each side is one balanced tree, sorted by priority, so the first entry is the next order to trade. There are
   no separate price levels that could be empty or have a wrong total. Every operation costs O(log R), where R
   is the number of resting orders. The trees are immutable: a changed book shares the unchanged parts with the
   old one, and the old one stays valid. *)

open Types

(** Place in the queue of one side: the better price first, then the earlier arrival. *)
module Place = struct
  type t = { price_rank : int; arrival : int }

  let compare a b =
    match compare a.price_rank b.price_rank with 0 -> compare a.arrival b.arrival | by_price -> by_price

  (** The lowest rank is the best price: the lowest for sell orders, the highest for buy orders. *)
  let make (side : Side.t) price arrival =
    let ticks = Price.to_int price in
    { price_rank = (match side with Buy -> -ticks | Sell -> ticks); arrival }
end

module Place_map = Map.Make (Place)
module Id_map = Map.Make (Order_id)

type t = {
  buys : resting Place_map.t;
  sells : resting Place_map.t;
  places : (Side.t * Place.t) Id_map.t;  (* where each resting order is *)
  owners : Participant.t Id_map.t;  (* every id ever accepted *)
  next_arrival : int;
}

let empty =
  {
    buys = Place_map.empty;
    sells = Place_map.empty;
    places = Id_map.empty;
    owners = Id_map.empty;
    next_arrival = 0;
  }

let queue book (side : Side.t) = match side with Buy -> book.buys | Sell -> book.sells

let with_queue book (side : Side.t) queue =
  match side with Buy -> { book with buys = queue } | Sell -> { book with sells = queue }

let orders book side = queue book side |> Place_map.bindings |> List.map snd
let owner book id = Id_map.find_opt id book.owners
let used_ids book = book.owners |> Id_map.bindings |> List.map fst

let find book id =
  Id_map.find_opt id book.places |> Option.map (fun (side, place) -> Place_map.find place (queue book side))

(** Add an order behind all others at its price. *)
let append book (order : resting) =
  let place = Place.make order.side order.price book.next_arrival in
  let book = with_queue book order.side (Place_map.add place order (queue book order.side)) in
  let places = Id_map.add order.id (order.side, place) book.places in
  { book with places; next_arrival = book.next_arrival + 1 }

let remove book (order : resting) =
  let _, place = Id_map.find order.id book.places in
  let book = with_queue book order.side (Place_map.remove place (queue book order.side)) in
  { book with places = Id_map.remove order.id book.places }

(** Give an order a new quantity; it keeps its place. *)
let set_qty book (order : resting) qty =
  let _, place = Id_map.find order.id book.places in
  with_queue book order.side (Place_map.add place { order with qty } (queue book order.side))

(** Fill some lots of an order; it leaves the book when nothing is left. *)
let take book (order : resting) lots =
  match Qty.sub order.qty lots with
  | None -> remove book order
  | Some left ->
      let filled = Book_intf.more_filled order.filled (Qty.to_int lots) in
      set_qty book { order with filled } left

(** The next order that a taker on this side would trade with, if its limit allows it. *)
let next_maker book side limit =
  match Place_map.min_binding_opt (queue book (Side.opposite side)) with
  | Some (_, maker) when crosses side limit maker.price -> Some maker
  | Some _ | None -> None

(** The order that takes: a new one, or an amended one that lost its place. [limit = None]: any price. *)
type taker = {
  id : Order_id.t;
  participant : Participant.t;
  side : Side.t;
  limit : Price.t option;
  stp : stp;
}

(* Match a taker with [left] lots: best price first, oldest first, at the resting order's price. Returns the
   book, the lots still open with what the taker has filled ([None]: nothing is open, or self-match prevention
   cancelled the taker) and the outputs so far, newest first. *)
let rec sweep book taker ~filled left outputs =
  match next_maker book taker.side taker.limit with
  | None -> (book, Some (left, filled), outputs)
  | Some maker when Participant.is_self_match taker.participant maker.participant ->
      self_match book taker ~filled left maker outputs
  | Some maker -> (
      let qty = Qty.min left maker.qty in
      let fill = Fill { maker = maker.id; taker = taker.id; price = maker.price; qty; auction = false } in
      let book = take book maker qty in
      let filled = Book_intf.more_filled filled (Qty.to_int qty) in
      match Qty.sub left qty with
      | None -> (book, None, fill :: outputs)
      | Some left -> sweep book taker ~filled left (fill :: outputs))

(* The next maker belongs to the taker's own participant: they must not trade. *)
and self_match book taker ~filled left maker outputs =
  let maker_cancelled = Cancelled { id = maker.id; remaining = maker.qty; self_match = true } in
  let taker_cancelled = Cancelled { id = taker.id; remaining = left; self_match = true } in
  match taker.stp with
  | Cancel_resting -> sweep (remove book maker) taker ~filled left (maker_cancelled :: outputs)
  | Cancel_aggressing -> (book, None, taker_cancelled :: outputs)
  | Cancel_both -> (remove book maker, None, taker_cancelled :: maker_cancelled :: outputs)
  | Decrement_and_cancel -> (
      match (Qty.sub maker.qty left, Qty.sub left maker.qty) with
      | None, None -> (remove book maker, None, taker_cancelled :: maker_cancelled :: outputs)
      | Some maker_left, _ ->
          (* The resting order is bigger: it gets smaller and keeps its place. *)
          let reduced = Reduced { id = maker.id; by = left; remaining = maker_left } in
          (set_qty book maker maker_left, None, taker_cancelled :: reduced :: outputs)
      | None, Some taker_left ->
          let reduced = Reduced { id = taker.id; by = maker.qty; remaining = taker_left } in
          sweep (remove book maker) taker ~filled taker_left (reduced :: maker_cancelled :: outputs))

(** Can a fill-or-kill order trade its whole quantity? Looks at the orders it would meet, best first, without
    changing anything. It stops at the limit, or at an own order that would cut the taker short. *)
let can_fill book taker qty =
  let rec walk makers missing =
    match (makers () : resting Seq.node) with
    | Nil -> false
    | Cons (maker, _) when not (crosses taker.side taker.limit maker.price) -> false
    | Cons (maker, worse) when Participant.is_self_match taker.participant maker.participant -> (
        match taker.stp with
        | Cancel_resting -> walk worse missing
        | Cancel_aggressing | Cancel_both | Decrement_and_cancel -> false)
    | Cons (maker, worse) -> (
        match Qty.sub missing maker.qty with None -> true | Some missing -> walk worse missing)
  in
  walk (queue book (Side.opposite taker.side) |> Place_map.to_seq |> Seq.map snd) qty

let reserve_id book id participant =
  if Id_map.mem id book.owners then None else Some { book with owners = Id_map.add id participant book.owners }

let new_order book ({ id; participant; side; qty; stp; kind } : new_order) =
  let limit = limit_price kind in
  let taker = { id; participant; side; limit; stp } in
  match reserve_id book id participant with
  | None -> (book, [ Rejected (id, Duplicate_order_id) ])
  | Some accepted -> (
      match kind with
      | Limit { post_only = true; _ } when Option.is_some (next_maker book side limit) ->
          (book, [ Rejected (id, Post_only_would_cross) ])
      | Fok _ when not (can_fill accepted taker qty) ->
          (accepted, [ Accepted id; Cancelled { id; remaining = qty; self_match = false } ])
      | Limit _ | Market | Ioc _ | Fok _ ->
          let book, left, outputs = sweep accepted taker ~filled:0 qty [ Accepted id ] in
          let book, outputs =
            match (left, kind) with
            | None, _ -> (book, outputs)
            | Some (qty, filled), Limit { price; post_only } ->
                (append book { id; participant; side; price; qty; filled; post_only }, outputs)
            | Some (remaining, _), (Market | Ioc _ | Fok _) ->
                (book, Cancelled { id; remaining; self_match = false } :: outputs)
          in
          (book, List.rev outputs))

let cancel book id =
  match find book id with
  | None -> (book, [ Rejected (id, Unknown_order_id) ])
  | Some order -> (remove book order, [ Cancelled { id; remaining = order.qty; self_match = false } ])

let amend book id change =
  match find book id with
  | None -> (book, [ Rejected (id, Unknown_order_id) ])
  | Some order -> (
      match Book_intf.amended order change with
      | None -> (remove book order, [ Ended_by_amend { id; remaining = order.qty } ])
      | Some (price, qty) ->
          let amended = Book_intf.amended_to order change price qty in
          if Book_intf.keeps_place order price qty then (set_qty book order qty, [ amended ])
          else if order.post_only && Option.is_some (next_maker book order.side (Some price)) then
            (book, [ Rejected (id, Post_only_would_cross) ])
          else
            (* It leaves the queue and arrives again, like a new limit order with the same id. *)
            let { participant; side; filled; _ } : resting = order in
            let taker = { id; participant; side; limit = Some price; stp = Cancel_resting } in
            let book, left, outputs = sweep (remove book order) taker ~filled qty [ amended ] in
            let rest (qty, filled) = append book { order with price; qty; filled } in
            (Option.fold left ~none:book ~some:rest, List.rev outputs))

let apply book = function
  | New order -> new_order book order
  | Cancel id -> cancel book id
  | Amend { id; change } -> amend book id change

let auction_rest book (order : resting) =
  match reserve_id book order.id order.participant with
  | None -> (book, [ Rejected (order.id, Duplicate_order_id) ])
  | Some book -> (append book order, [ Accepted order.id ])

let auction_amend book id change =
  match find book id with
  | None -> (book, [ Rejected (id, Unknown_order_id) ])
  | Some order -> (
      match Book_intf.amended order change with
      | None -> (remove book order, [ Ended_by_amend { id; remaining = order.qty } ])
      | Some (price, qty) ->
          let book =
            if Book_intf.keeps_place order price qty then set_qty book order qty
            else append (remove book order) { order with price; qty }
          in
          (book, [ Book_intf.amended_to order change price qty ]))

let auction_fill book id lots =
  match find book id with
  | None -> invalid_arg "auction fill of an order that is not resting"
  | Some order -> take book order lots
