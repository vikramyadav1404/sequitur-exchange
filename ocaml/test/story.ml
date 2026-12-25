(* Prints what happens, step by step: the OCaml side of test/support/story.ts. A story in a test here has the same
   name, the same commands and, letter for letter, the same text as the TypeScript one; test/ocaml.test.ts checks
   that. Every story runs with the real book and with the reference book. *)

open Sequitur
open Types

let sprintf = Printf.sprintf
let id = Order_id.to_int
let qty = Qty.to_int
let price = Price.to_int
let lower (side : Side.t) = match side with Buy -> "buy" | Sell -> "sell"

let stp_name = function
  | Cancel_resting -> "CancelResting"
  | Cancel_aggressing -> "CancelAggressing"
  | Cancel_both -> "CancelBoth"
  | Decrement_and_cancel -> "DecrementAndCancel"

(* ---------- one line per command ---------- *)

let show_new (o : new_order) =
  let name = Participant.to_string o.participant in
  let who = if String.equal name (Build.default_participant o.side) then "" else sprintf " [%s]" name in
  let stp = match o.stp with Cancel_resting -> "" | stp -> sprintf " stp=%s" (stp_name stp) in
  let before, at =
    match o.kind with
    | Limit { price = p; post_only } -> ((if post_only then "post-only " else ""), sprintf "@%d" (price p))
    | Ioc { price = p } -> ("ioc ", sprintf "@%d" (price p))
    | Fok { price = p } -> ("fok ", sprintf "@%d" (price p))
    | Market -> ("market ", "")
  in
  sprintf "%s%s #%d %d%s%s%s" before (lower o.side) (id o.id) (qty o.qty) at who stp

let show_amount = function Whole q -> sprintf " whole=%d" (qty q) | Left q -> sprintf " qty=%d" (qty q)

let show_change = function
  | New_price p -> sprintf " price=%d" (price p)
  | New_qty amount -> show_amount amount
  | New_price_and_qty (p, amount) -> sprintf " price=%d%s" (price p) (show_amount amount)

let show_config (config : risk_config) =
  let field name = Option.map (sprintf "\"%s\":%d" name) in
  let own (limits : limits) =
    [ field "maxOrderQty" (Option.map qty limits.max_order_qty); field "maxAbsPosition" limits.max_abs_position ]
  in
  let json fields = sprintf "{%s}" (String.concat "," (List.filter_map Fun.id fields)) in
  let override (who, limits) =
    json (Some (sprintf "\"participant\":\"%s\"" (Participant.to_string who)) :: own limits)
  in
  let overrides =
    match Participant_map.bindings config.overrides with
    | [] -> None
    | all -> Some (sprintf "\"overrides\":[%s]" (String.concat "," (List.map override all)))
  in
  json ((field "collarTicks" config.collar_ticks :: own config.default_limits) @ [ overrides ])

let show_command = function
  | Halt -> "halt"
  | Resume -> "resume"
  | Cancel_own who -> sprintf "cancel all orders of %s" (Participant.to_string who)
  | Operator_cancel Everybodys -> "operator cancels all orders of everybody"
  | Operator_cancel (Orders_of who) -> sprintf "operator cancels all orders of %s" (Participant.to_string who)
  | Disable who -> sprintf "disable %s" (Participant.to_string who)
  | Enable who -> sprintf "enable %s" (Participant.to_string who)
  | Order (New order) -> show_new order
  | Order (Cancel i) -> sprintf "cancel #%d" (id i)
  | Order (Amend { id = i; change }) -> sprintf "amend #%d%s" (id i) (show_change change)
  | Set_config config -> sprintf "config %s" (show_config config)
  | Change_phase change ->
      let details =
        match change with
        | To_auction_input a -> sprintf " ref=%d band=%d%%" (price a.reference_price) a.band_percent
        | To_auction_random_close r -> sprintf " seed=%d window=%d" r.seed r.window
        | To_pre_open | To_continuous | To_auction_no_cancel | To_closed -> ""
      in
      sprintf "phase %s%s" (Canonical.phase_name (Phase.target change)) details

(* ---------- one line per output ---------- *)

let show_output = function
  | Accepted i -> sprintf "Accepted #%d" (id i)
  | Rejected (i, reason) -> sprintf "Rejected #%d (%s)" (id i) (Canonical.reject_reason reason)
  | Fill { maker; taker; price = p; qty = q; auction = true } ->
      sprintf "Fill (auction) sell #%d / buy #%d %d@%d" (id maker) (id taker) (qty q) (price p)
  | Fill { maker; taker; price = p; qty = q; auction = false } ->
      sprintf "Fill #%d <- #%d %d@%d" (id maker) (id taker) (qty q) (price p)
  | Cancelled { id = i; remaining; self_match } ->
      sprintf "Cancelled #%d (%d left)%s" (id i) (qty remaining) (if self_match then " [self-match]" else "")
  | Ended_by_amend { id = i; remaining } -> sprintf "Cancelled #%d (%d left) [by its amend]" (id i) (qty remaining)
  | Amended { id = i; side = _; price = p; qty = q; filled } ->
      let before = Option.fold filled ~none:"" ~some:(sprintf ", %d filled before") in
      sprintf "Amended #%d -> %d@%d%s" (id i) (qty q) (price p) before
  | Reduced { id = i; by; remaining } ->
      sprintf "Reduced #%d by %d (%d left) [self-match]" (id i) (qty by) (qty remaining)
  | Phase_changed name -> sprintf "Phase -> %s" (Canonical.phase_name name)
  | Phase_change_rejected { from; target; would_trade } ->
      let why = if would_trade then ": it would trade, and the market is halted" else "" in
      sprintf "PhaseChange %s -> %s rejected%s" (Canonical.phase_name from) (Canonical.phase_name target) why
  | Uncrossed None -> "Uncrossed: nothing can trade"
  | Uncrossed (Some (p, volume)) -> sprintf "Uncrossed at %d, volume %d" (price p) volume
  | Halted { since } -> sprintf "Halted since e%d" since
  | Resumed { since = Some since } -> sprintf "Resumed, it was halted since e%d" since
  | Resumed { since = None } -> "Resumed, but it was not halted"
  | All_cancelled orders -> sprintf "All cancelled: %d" orders
  | Cancel_all_rejected reason -> sprintf "Cancel all: rejected (%s)" (Canonical.reject_reason reason)
  | Disabled { since } -> sprintf "Disabled since e%d" since
  | Enabled { since = Some since } -> sprintf "Enabled, he was disabled since e%d" since
  | Enabled { since = None } -> "Enabled, but he was not disabled"

(* ---------- the book as a price ladder ---------- *)

(** Sell levels from the worst to the best price, a line, buy levels from the best to the worst. *)
let show_book ~buys ~sells =
  let same_price (a : resting) (b : resting) = Price.equal a.price b.price in
  let rec levels = function
    | [] -> []
    | (first : resting) :: _ as orders ->
        let level, worse = List.partition (same_price first) orders in
        (first.price, level) :: levels worse
  in
  let digits (o : resting) = String.length (string_of_int (price o.price)) in
  let width = List.fold_left (fun widest o -> max widest (digits o)) 1 (buys @ sells) in
  let line side (p, orders) =
    let order (o : resting) = sprintf "#%d:%d" (id o.id) (qty o.qty) in
    sprintf "%s %*d | %s" side width (price p) (String.concat " " (List.map order orders))
  in
  match (buys, sells) with
  | [], [] -> [ "(empty book)" ]
  | _ ->
      let asks = List.rev_map (line "ASK") (levels sells) and bids = List.map (line "BID") (levels buys) in
      asks @ [ String.make (width + 6) '-' ] @ bids

let step ~number command outputs ~buys ~sells =
  (sprintf "%s. %s" number (show_command command) :: List.map (fun o -> "   " ^ show_output o) outputs)
  @ List.map (fun line -> "   | " ^ line) (show_book ~buys ~sells)

(* ---------- stories ---------- *)

let print_same real reference =
  let same = List.equal String.equal real reference in
  let all = if same then real else ("THE REFERENCE TELLS ANOTHER STORY:" :: reference) @ ("THE REAL ONE:" :: real) in
  List.iter print_endline all

let tell_book (module Book : Book_intf.S) commands =
  let one (book, number) command =
    let order_command =
      match command with
      | Order c -> c
      | Cancel_own _ | Operator_cancel _ | Halt | Resume | Disable _ | Enable _ | Set_config _ | Change_phase _ ->
          invalid_arg "not for a book"
    in
    let book, outputs = Book.apply book order_command in
    let buys = Book.orders book Buy and sells = Book.orders book Sell in
    ((book, number + 1), step ~number:(string_of_int number) command outputs ~buys ~sells)
  in
  List.concat (snd (List.fold_left_map one (Book.empty, 1) commands))

(** Order commands on a book alone. *)
let book commands = print_same (tell_book (module Order_book) commands) (tell_book (module Reference_book) commands)

let tell_engine (module Engine : Engine.S) commands =
  let one state command =
    let seq = Engine.last_seq state + 1 in
    let state, outputs = Engine.step state { seq; command } in
    let number = sprintf "e%d" seq in
    (state, step ~number command outputs ~buys:(Engine.orders state Buy) ~sells:(Engine.orders state Sell))
  in
  let state, steps = List.fold_left_map one Engine.initial commands in
  let risk = Engine.risk state in
  let position (who, lots) = sprintf "[\"%s\",%d]" (Participant.to_string who) lots in
  let positions = String.concat "," (List.map position (Participant_map.bindings risk.positions)) in
  let last = Option.fold risk.last_trade_price ~none:"-" ~some:(fun p -> string_of_int (price p)) in
  List.concat steps @ [ sprintf "positions [%s] last trade %s" positions last ]

let tell_both commands = (tell_engine (module Engine.Real) commands, tell_engine (module Engine.Reference) commands)

(** Any commands on the whole engine; at the end the positions and the last trade price. *)
let engine commands =
  let real, reference = tell_both commands in
  print_same real reference

(** The same without the book after every step. *)
let outcomes commands =
  let without_book = List.filter (fun line -> not (String.starts_with (String.trim line) ~prefix:"|")) in
  let real, reference = tell_both commands in
  print_same (without_book real) (without_book reference)
