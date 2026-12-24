open Types

type t = { config : risk_config; positions : int Participant_map.t; last_trade_price : Price.t option }

let no_limits = { max_order_qty = None; max_abs_position = None }

let initial =
  {
    config = { collar_ticks = None; default_limits = no_limits; overrides = Participant_map.empty };
    positions = Participant_map.empty;
    last_trade_price = None;
  }

let limits_for config participant =
  let own = Participant_map.find_opt participant config.overrides |> Option.value ~default:no_limits in
  let pick own default = if Option.is_some own then own else default in
  {
    max_order_qty = pick own.max_order_qty config.default_limits.max_order_qty;
    max_abs_position = pick own.max_abs_position config.default_limits.max_abs_position;
  }

type request = { participant : Participant.t; side : Side.t; qty : Qty.t; price : Price.t option }

let position risk participant = Participant_map.find_opt participant risk.positions |> Option.value ~default:0

let check risk { participant; side; qty; price } ~open_qty =
  let limits = limits_for risk.config participant in
  let too_big = match limits.max_order_qty with Some limit -> Qty.compare qty limit > 0 | None -> false in
  let outside_collar =
    match (risk.config.collar_ticks, price, risk.last_trade_price) with
    | Some collar, Some price, Some last -> abs (Price.to_int price - Price.to_int last) > collar
    | _ -> false
  in
  let above_position_limit () =
    match limits.max_abs_position with
    | None -> false
    | Some limit -> (
        (* If this order and every open order on the same side filled. A buy order can only break the limit for long
           positions, and a sell order the one for short ones (D32, D70). *)
        let lots = open_qty () + Qty.to_int qty in
        let position = position risk participant in
        match side with Buy -> position + lots > limit | Sell -> position - lots < -limit)
  in
  if too_big then Some Risk_max_order_qty
  else if outside_collar then Some Risk_price_collar
  else if above_position_limit () then Some Risk_position
  else None

let move positions participant lots =
  let change before =
    match Option.value before ~default:0 + lots with 0 -> None | position -> Some position
  in
  Participant_map.update participant change positions

let after_fills risk outputs ~(taker_side : Side.t) ~owner =
  let after risk = function
    | Fill { maker; taker; price; qty; auction = _ } ->
        let bought = match taker_side with Buy -> Qty.to_int qty | Sell -> -Qty.to_int qty in
        let positions = move (move risk.positions (owner taker) bought) (owner maker) (-bought) in
        { risk with positions; last_trade_price = Some price }
    | Accepted _ | Rejected _ | Cancelled _ | Amended _ | Reduced _ | Phase_changed _ | Phase_change_rejected _
    | Uncrossed _ ->
        risk
  in
  List.fold_left after risk outputs
