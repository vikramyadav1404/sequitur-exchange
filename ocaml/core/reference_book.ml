(* REFERENCE BOOK, the OCaml side of src/reference/referenceBook.ts.
   All resting orders are in one list, oldest first, and every match sorts it again. It must stay this simple:
   its only job is to be clearly right. Never optimise it. *)

open Types

type t = {
  resting : resting list;  (* oldest first *)
  owners : (Order_id.t * Participant.t) list;  (* every id ever accepted *)
}

let empty = { resting = []; owners = [] }

let orders book side =
  let best_first (a : resting) (b : resting) =
    match (side : Side.t) with Buy -> Price.compare b.price a.price | Sell -> Price.compare a.price b.price
  in
  (* The sort is stable: orders with the same price stay in arrival order. *)
  book.resting |> List.filter (fun (o : resting) -> Side.equal o.side side) |> List.stable_sort best_first

let has_id id (o : resting) = Order_id.equal o.id id
let find book id = List.find_opt (has_id id) book.resting
let owner book id = book.owners |> List.find_opt (fun (used, _) -> Order_id.equal used id) |> Option.map snd
let used_ids book = book.owners |> List.map fst |> List.sort Order_id.compare
let remove book id = { book with resting = List.filter (fun o -> not (has_id id o)) book.resting }
let append book order = { book with resting = book.resting @ [ order ] }

(** Give an order a new quantity; it keeps its place. *)
let set_qty book id qty =
  { book with resting = List.map (fun (o : resting) -> if has_id id o then { o with qty } else o) book.resting }

(** Take lots off an order; it leaves the book when nothing is left. *)
let take book (order : resting) lots =
  match Qty.sub order.qty lots with None -> remove book order.id | Some left -> set_qty book order.id left

(** The same if they were traded: then the order counts them. *)
let fill book (order : resting) lots =
  let count (o : resting) =
    if has_id order.id o then { o with filled = Book_intf.more_filled o.filled (Qty.to_int lots) } else o
  in
  let book = take book order lots in
  { book with resting = List.map count book.resting }

let reserve_id book id participant =
  match owner book id with
  | Some _ -> None
  | None -> Some { book with owners = (id, participant) :: book.owners }

let best_opposite book side limit =
  match orders book (Side.opposite side) with
  | best :: _ when crosses side limit best.price -> Some best
  | _ -> None

(* Trade with the best opposite order, again and again. Returns the book, what is left of the taker, and the
   outputs in order. *)
let rec match_orders book ~id ~participant ~side ~limit ~stp left =
  let continue book left = match_orders book ~id ~participant ~side ~limit ~stp left in
  match best_opposite book side limit with
  | None -> (book, Some left, [])
  | Some maker ->
      let own = Participant.is_self_match participant maker.participant in
      let lots = Qty.min left maker.qty in
      let cancelled id remaining = Cancelled { id; remaining; self_match = true } in
      let after_both_lost_lots book outputs =
        match Qty.sub left lots with
        | None -> (book, None, outputs)
        | Some left ->
            let book, left, later = continue book left in
            (book, left, outputs @ later)
      in
      if not own then
        after_both_lost_lots (fill book maker lots)
          [ Fill { maker = maker.id; taker = id; price = maker.price; qty = lots; auction = false } ]
      else begin
        match stp with
        | Cancel_resting ->
            let book, left, later = continue (remove book maker.id) left in
            (book, left, cancelled maker.id maker.qty :: later)
        | Cancel_aggressing -> (book, None, [ cancelled id left ])
        | Cancel_both -> (remove book maker.id, None, [ cancelled maker.id maker.qty; cancelled id left ])
        | Decrement_and_cancel ->
            (* Both lose the smaller quantity; whoever has nothing left is cancelled. *)
            let lose id qty =
              match Qty.sub qty lots with
              | None -> cancelled id lots
              | Some remaining -> Reduced { id; by = lots; remaining }
            in
            after_both_lost_lots (take book maker lots) [ lose maker.id maker.qty; lose id left ]
      end

let filled outputs =
  let lots = function
    | Fill { qty; _ } -> Qty.to_int qty
    | Accepted _ | Rejected _ | Cancelled _ | Ended_by_amend _ | Amended _ | Reduced _ | Phase_changed _
    | Phase_change_rejected _ | Uncrossed _ | Halted _ | Resumed _ | All_cancelled _ | Cancel_all_rejected _
    | Disabled _ | Enabled _ ->
        0
  in
  List.fold_left (fun sum output -> sum + lots output) 0 outputs

let new_order book ({ id; participant; side; qty; stp; kind } : new_order) =
  let limit = limit_price kind in
  let post_only = match kind with Limit { post_only; _ } -> post_only | Market | Ioc _ | Fok _ -> false in
  if Option.is_some (owner book id) then (book, [ Rejected (id, Duplicate_order_id) ])
  else if post_only && Option.is_some (best_opposite book side limit) then
    (book, [ Rejected (id, Post_only_would_cross) ])
  else
    let accepted = { book with owners = (id, participant) :: book.owners } in
    let after, left, outputs = match_orders accepted ~id ~participant ~side ~limit ~stp qty in
    let rest_is_cancelled remaining = Cancelled { id; remaining; self_match = false } in
    let book, outputs =
      match (kind, left) with
      | Fok _, _ when filled outputs < Qty.to_int qty -> (accepted, [ rest_is_cancelled qty ])
      | _, None -> (after, outputs)
      | Limit { price; post_only }, Some qty ->
          (append after { id; participant; side; price; qty; filled = filled outputs; post_only }, outputs)
      | (Market | Ioc _ | Fok _), Some left -> (after, outputs @ [ rest_is_cancelled left ])
    in
    (book, Accepted id :: outputs)

let cancel book id =
  match find book id with
  | None -> (book, [ Rejected (id, Unknown_order_id) ])
  | Some order -> (remove book id, [ Cancelled { id; remaining = order.qty; self_match = false } ])

let amend book id change =
  match find book id with
  | None -> (book, [ Rejected (id, Unknown_order_id) ])
  | Some order -> (
      match Book_intf.amended order change with
      | None -> (remove book id, [ Ended_by_amend { id; remaining = order.qty } ])
      | Some (price, qty) ->
          let amended = Book_intf.amended_to order change price qty in
          if Book_intf.keeps_place order price qty then (set_qty book id qty, [ amended ])
          else if order.post_only && Option.is_some (best_opposite book order.side (Some price)) then
            (book, [ Rejected (id, Post_only_would_cross) ])
          else
            let book, left, outputs =
              match_orders (remove book id) ~id ~participant:order.participant ~side:order.side ~limit:(Some price)
                ~stp:Cancel_resting qty
            in
            let rest qty = append book { order with price; qty; filled = Book_intf.more_filled order.filled (filled outputs) } in
            (Option.fold left ~none:book ~some:rest, amended :: outputs))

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
      | None -> (remove book id, [ Ended_by_amend { id; remaining = order.qty } ])
      | Some (price, qty) ->
          let book =
            if Book_intf.keeps_place order price qty then set_qty book id qty
            else append (remove book id) { order with price; qty }
          in
          (book, [ Book_intf.amended_to order change price qty ]))

let auction_fill book id lots =
  match find book id with
  | None -> invalid_arg "auction fill of an order that is not resting"
  | Some order -> fill book order lots
