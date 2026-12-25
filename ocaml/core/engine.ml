open Types

exception Sequence_error of { expected : int; got : int }

module type S = sig
  type state

  val initial : state
  val step : state -> event -> state * output list
  val last_seq : state -> int
  val orders : state -> Side.t -> resting list
  val risk : state -> Risk.t
  val canonical : state -> string
end

module Make (Book : Book_intf.S) (Auction : Uncross.S) = struct
  type state = {
    book : Book.t;
    last_seq : int;
    risk : Risk.t;
    phase : Phase.t;
    tells_filled : bool;
        (* An order was amended by its whole quantity (D87). From then on what the orders have filled decides about
           later events, so it is part of the state's text. *)
    halted_at : int option;  (* the event that has halted the market (D88) *)
    disabled : int Participant_map.t;  (* who gets no order in, and since which event (D92) *)
  }

  let initial =
    {
      book = Book.empty;
      last_seq = 0;
      risk = Risk.initial;
      phase = Continuous;
      tells_filled = false;
      halted_at = None;
      disabled = Participant_map.empty;
    }

  let last_seq state = state.last_seq
  let orders state side = Book.orders state.book side
  let risk state = state.risk
  let refuse state id reason = (state, [ Rejected (id, reason) ])
  let with_book state (book, outputs) = ({ state with book }, outputs)

  let owner book id =
    match Book.owner book id with
    | Some participant -> participant
    | None -> invalid_arg "a fill of an order that nobody sent"

  let total lots = List.fold_left (fun sum qty -> sum + Qty.to_int qty) 0 lots

  (** The risk gate's answer for a new order or an amend. [None]: it may go on. An amend of an order that is not
      resting is not checked, because the book refuses it. *)
  let risk_problem state command =
    let waiting =
      match state.phase with
      | Closing_auction { at_auction; _ } -> at_auction
      | Pre_open | Continuous | Closed -> []
    in
    (* Lots this participant has open on this side: in the book, and in at-auction orders that wait. *)
    let open_qty participant side ~except () =
      let is_left_out id = match except with None -> false | Some left_out -> Order_id.equal id left_out in
      let in_book (o : resting) =
        if Participant.equal o.participant participant && not (is_left_out o.id) then Some o.qty else None
      in
      let waits (o : Phase.at_auction) =
        if Participant.equal o.participant participant && Side.equal o.side side then Some o.qty else None
      in
      total (List.filter_map in_book (orders state side)) + total (List.filter_map waits waiting)
    in
    match command with
    | Cancel _ -> None
    | New { participant; side; qty; kind; _ } ->
        Risk.check state.risk
          { participant; side; qty; size = qty; price = limit_price kind }
          ~open_qty:(open_qty participant side ~except:None)
    | Amend { id; change } -> (
        match Book.find state.book id with
        | None -> None
        | Some ({ participant; side; _ } as order) -> (
            match Book_intf.amended order change with
            | None -> None (* it is a cancel, and those are never refused because of a limit *)
            | Some (_, qty) ->
                (* The order's own open lots are replaced, not added. *)
                Risk.check state.risk
                  { participant; side; qty; size = Option.value (new_whole change) ~default:qty; price = new_price change }
                  ~open_qty:(open_qty participant side ~except:(Some id))))

  (** Continuous trading: the risk gate, then the book, then the new positions. *)
  let trade state command id ~taker_side =
    match risk_problem state command with
    | Some reason -> refuse state id reason
    | None ->
        let book, outputs = Book.apply state.book command in
        let risk = Risk.after_fills state.risk outputs ~taker_side ~owner:(owner book) in
        ({ state with book; risk }, outputs)

  (** The closing auction collects orders; nothing trades until the uncross. *)
  let collect state (auction : Phase.auction) command =
    let { Phase.lo; hi } = Phase.limits_now auction in
    let inside price = Price.compare lo price <= 0 && Price.compare price hi <= 0 in
    let may_change = match auction.stage with Input -> true | No_cancel _ | Random_close _ -> false in
    let with_waiting at_auction = { state with phase = Closing_auction { auction with at_auction } } in
    match command with
    | New { id; kind = Ioc _ | Fok _ | Limit { post_only = true; _ }; _ } -> refuse state id Wrong_phase
    | New { id; participant; side; qty; kind = Market; _ } -> (
        match risk_problem state command with
        | Some reason -> refuse state id reason
        | None -> (
            match Book.reserve_id state.book id participant with
            | None -> refuse state id Duplicate_order_id
            | Some book ->
                let waiting = auction.at_auction @ [ { id; participant; side; qty } ] in
                ({ (with_waiting waiting) with book }, [ Accepted id ])))
    | New { id; participant; side; qty; kind = Limit { price; post_only = false }; _ } -> (
        if not (inside price) then refuse state id Outside_auction_limit
        else
          match risk_problem state command with
          | Some reason -> refuse state id reason
          | None ->
              Book.auction_rest state.book { id; participant; side; price; qty; filled = 0; post_only = false }
              |> with_book state)
    | (Cancel id | Amend { id; _ }) when not may_change -> refuse state id Wrong_phase
    | Cancel id -> (
        let is_it (order : Phase.at_auction) = Order_id.equal order.id id in
        match List.find_opt is_it auction.at_auction with
        | None -> Book.apply state.book command |> with_book state
        | Some { qty; _ } ->
            let others = List.filter (fun order -> not (is_it order)) auction.at_auction in
            (with_waiting others, [ Cancelled { id; remaining = qty; self_match = false } ]))
    | Amend { id; change } -> (
        let ends (order : resting) = Option.is_none (Book_intf.amended order change) in
        let price_is_fine =
          match new_price change with
          | None -> true
          | Some price -> inside price || Option.fold (Book.find state.book id) ~none:false ~some:ends
        in
        if not price_is_fine then refuse state id Outside_auction_limit
        else
          match risk_problem state command with
          | Some reason -> refuse state id reason
          | None -> Book.auction_amend state.book id change |> with_book state)

  (** A cancel goes on also in a halted market, as far as the phase allows it. Orders and amends do not (D88). *)
  let order_command state command =
    match (state.phase, command) with
    | _, (New { id; _ } | Amend { id; _ }) when Option.is_some state.halted_at -> refuse state id Market_halted
    | _, New { id; participant; _ } when Participant_map.mem participant state.disabled -> refuse state id Trader_disabled
    | Closing_auction auction, _ -> collect state auction command
    | (Pre_open | Continuous | Closed), Cancel _ -> Book.apply state.book command |> with_book state
    | (Pre_open | Closed), (New { id; _ } | Amend { id; _ }) -> refuse state id Wrong_phase
    | Continuous, New { id; side; _ } -> trade state command id ~taker_side:side
    | Continuous, Amend { id; _ } -> (
        match Book.find state.book id with
        | None -> refuse state id Unknown_order_id
        | Some { side; _ } -> trade state command id ~taker_side:side)

  (** Cancel all open orders of these participants in one event (D88): the buys in their priority order, the sells, and
      then the at-auction orders that wait. *)
  let cancel_all state is_wanted =
    let in_book =
      List.filter (fun (o : resting) -> is_wanted o.participant) (orders state Buy @ orders state Sell)
    in
    let one book (o : resting) = Book.apply book (Cancel o.id) in
    let book, cancelled = List.fold_left_map one state.book in_book in
    let phase, waiting =
      match state.phase with
      | Closing_auction auction ->
          let gone, stay =
            List.partition (fun (o : Phase.at_auction) -> is_wanted o.participant) auction.at_auction
          in
          (Phase.Closing_auction { auction with at_auction = stay }, gone)
      | (Pre_open | Continuous | Closed) as phase -> (phase, [])
    in
    let cancel (o : Phase.at_auction) = Cancelled { id = o.id; remaining = o.qty; self_match = false } in
    let gone = List.concat cancelled @ List.map cancel waiting in
    ({ state with book; phase }, gone @ [ All_cancelled (List.length gone) ])

  (** A participant can do by himself what he could do order by order. *)
  let cancel_own state participant =
    match state.phase with
    | Closing_auction { stage = No_cancel _ | Random_close _; _ } -> (state, [ Cancel_all_rejected Wrong_phase ])
    | Closing_auction { stage = Input; _ } | Pre_open | Continuous | Closed ->
        cancel_all state (Participant.equal participant)

  (** Cancel all of his orders and take no new one from him: both in one event, so nothing can come in between (D92). *)
  let disable state participant ~seq =
    let since = Option.value (Participant_map.find_opt participant state.disabled) ~default:seq in
    let disabled = Participant_map.add participant since state.disabled in
    let state, outputs = cancel_all { state with disabled } (Participant.equal participant) in
    (state, Disabled { since } :: outputs)

  let enable state participant =
    let since = Participant_map.find_opt participant state.disabled in
    ({ state with disabled = Participant_map.remove participant state.disabled }, [ Enabled { since } ])

  (** Trade everything that can trade at one price, cancel what is left of the at-auction orders, and close. *)
  let uncross_and_close state (auction : Phase.auction) =
    let queue side =
      let waiting (o : Phase.at_auction) =
        if Side.equal o.side side then Some { Uncross.id = o.id; price = None; qty = o.qty } else None
      in
      let resting ({ id; price; qty; _ } : resting) = { Uncross.id; price = Some price; qty } in
      List.filter_map waiting auction.at_auction @ List.map resting (orders state side)
    in
    let result = Auction.uncross ~buys:(queue Buy) ~sells:(queue Sell) ~reference:auction.reference_price in
    let fills = match result with None -> [] | Some { fills; _ } -> fills in
    (* Take lots off an order: off a waiting one, or else off one in the book. *)
    let take id lots (book, waiting) =
      let is_it (o : Phase.at_auction) = Order_id.equal o.id id in
      let less o =
        if is_it o then Qty.sub o.qty lots |> Option.map (fun qty -> { o with qty }) else Some o
      in
      if List.exists is_it waiting then (book, List.filter_map less waiting)
      else (Book.auction_fill book id lots, waiting)
    in
    let after rest ({ sell; buy; qty } : Uncross.fill) = rest |> take sell qty |> take buy qty in
    let book, unfilled = List.fold_left after (state.book, auction.at_auction) fills in
    let trades =
      match result with
      | None -> [ Uncrossed None ]
      | Some { price; volume; _ } ->
          let trade ({ sell; buy; qty } : Uncross.fill) =
            Fill { maker = sell; taker = buy; price; qty; auction = true }
          in
          Uncrossed (Some (price, volume)) :: List.map trade fills
    in
    let cancel (o : Phase.at_auction) = Cancelled { id = o.id; remaining = o.qty; self_match = false } in
    let risk = Risk.after_fills state.risk trades ~taker_side:Buy ~owner:(owner book) in
    ({ state with book; risk; phase = Closed }, trades @ List.map cancel unfilled @ [ Phase_changed Closed ])

  (** The allowed changes of phase, each with the data that it needs. *)
  let change_phase state change ~seq =
    let move phase = ({ state with phase }, [ Phase_changed (Phase.name phase) ]) in
    let refused ~would_trade =
      let from = Phase.name state.phase and target = Phase.target change in
      (state, [ Phase_change_rejected { from; target; would_trade } ])
    in
    match[@warning "-4"] (state.phase, change) with
    | Pre_open, To_continuous -> move Continuous
    | Continuous, To_auction_input { reference_price; band_percent } ->
        let band = Phase.band_for reference_price ~percent:band_percent in
        move (Closing_auction { stage = Input; reference_price; band; at_auction = [] })
    | Closing_auction ({ stage = Input; _ } as auction), To_auction_no_cancel ->
        (* From now on new limits have to be between the best buy and the best sell price of this moment. *)
        let range : Phase.range =
          match (orders state Buy, orders state Sell) with
          | { price = buy; _ } :: _, { price = sell; _ } :: _ ->
              { lo = Price.min buy sell; hi = Price.max buy sell }
          | [], _ | _, [] -> auction.band
        in
        move (Closing_auction { auction with stage = No_cancel range })
    | Closing_auction ({ stage = No_cancel range; _ } as auction), To_auction_random_close { seed; window } ->
        let close_at = Phase.close_at ~change_seq:seq ~seed ~window in
        move (Closing_auction { auction with stage = Random_close { range; close_at } })
    | Closing_auction auction, To_closed ->
        let ((_, outputs) as closed) = uncross_and_close state auction in
        let trades = List.exists (function Fill _ -> true | _ -> false) outputs in
        (* Nothing trades in a halted market (D88). *)
        if trades && Option.is_some state.halted_at then refused ~would_trade:true else closed
    | Continuous, To_closed -> move Closed
    | Closed, To_pre_open -> move Pre_open
    | _ ->
        (* A wildcard on purpose: a change that is not listed above is refused, also with a new phase. *)
        refused ~would_trade:false

  let step state { seq; command } =
    let expected = state.last_seq + 1 in
    if seq <> expected then raise (Sequence_error { expected; got = seq });
    let state = { state with last_seq = seq } in
    (* The random close comes before the first event that has reached its number. In a halted market it waits, and a halt
       that comes at that moment is the first of the two (D88). *)
    let stands_still = Option.is_some state.halted_at || match[@warning "-4"] command with Halt -> true | _ -> false in
    let is_due (auction : Phase.auction) =
      match auction.stage with
      | Random_close { close_at; _ } -> seq >= close_at && not stands_still
      | Input | No_cancel _ -> false
    in
    let state, closing =
      match state.phase with
      | Closing_auction auction when is_due auction -> uncross_and_close state auction
      | Pre_open | Continuous | Closing_auction _ | Closed -> (state, [])
    in
    let state, outputs =
      match command with
      | Order command -> order_command { state with risk = Risk.after_sending state.risk command } command
      | Cancel_own participant -> cancel_own state participant
      | Operator_cancel Everybodys -> cancel_all state (fun _ -> true)
      | Operator_cancel (Orders_of participant) -> cancel_all state (Participant.equal participant)
      | Halt ->
          let since = Option.value state.halted_at ~default:seq in
          ({ state with halted_at = Some since }, [ Halted { since } ])
      | Resume -> ({ state with halted_at = None }, [ Resumed { since = state.halted_at } ])
      | Disable participant -> disable state participant ~seq
      | Enable participant -> enable state participant
      | Set_config config -> ({ state with risk = { state.risk with config } }, [])
      | Change_phase change -> change_phase state change ~seq
    in
    let names_whole =
      match command with
      | Order (Amend { change; _ }) -> Option.is_some (new_whole change)
      | Order (New _ | Cancel _)
      | Cancel_own _ | Operator_cancel _ | Halt | Resume | Disable _ | Enable _ | Set_config _ | Change_phase _ ->
          false
    in
    let refused = List.exists (function Rejected _ -> true | _ -> false) [@warning "-4"] in
    ({ state with tells_filled = state.tells_filled || (names_whole && not (refused outputs)) }, closing @ outputs)

  let canonical state =
    Canonical.state ~last_seq:state.last_seq ~buys:(orders state Buy) ~sells:(orders state Sell)
      ~used_ids:(Book.used_ids state.book) ~risk:state.risk ~phase:state.phase ~tells_filled:state.tells_filled
      ~halted_at:state.halted_at ~disabled:state.disabled
end

module Real = Make (Order_book) (Uncross)
module Reference = Make (Reference_book) (Reference_uncross)
