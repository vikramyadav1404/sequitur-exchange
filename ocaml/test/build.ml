(* Short helpers for hand-written commands: the OCaml side of test/support/builders.ts. A number that is not a
   valid price, quantity or id raises. *)

open Sequitur
open Types

(** Who sends an order when the test does not say it. Buy and sell orders have different senders, so a trade
    between two unnamed orders is never a self-match. *)
let default_participant : Side.t -> string = function Buy -> "P1" | Sell -> "P2"

let participant name = Option.get (Participant.of_string name)

let order side kind ?by ?(stp = Cancel_resting) id qty =
  let participant = participant (Option.value by ~default:(default_participant side)) in
  Order (New { id = Order_id.of_int_exn id; participant; side; qty = Qty.of_int_exn qty; stp; kind })

let limit side ?by ?stp id price qty =
  order side (Limit { price = Price.of_int_exn price; post_only = false }) ?by ?stp id qty

let post_only side ?by ?stp id price qty =
  order side (Limit { price = Price.of_int_exn price; post_only = true }) ?by ?stp id qty

let ioc side ?by ?stp id price qty = order side (Ioc { price = Price.of_int_exn price }) ?by ?stp id qty
let fok side ?by ?stp id price qty = order side (Fok { price = Price.of_int_exn price }) ?by ?stp id qty
let buy = limit Buy
let sell = limit Sell
let post_buy = post_only Buy
let post_sell = post_only Sell
let ioc_buy = ioc Buy
let ioc_sell = ioc Sell
let fok_buy = fok Buy
let fok_sell = fok Sell
let market_buy = order Buy Market
let market_sell = order Sell Market
let cancel id = Order (Cancel (Order_id.of_int_exn id))

(** [whole] is the whole order, with what it has filled; [qty] is what should be left, as in older logs. *)
let amend ?price ?qty ?whole id =
  let amount =
    match (whole, qty) with
    | Some lots, None -> Some (Whole (Qty.of_int_exn lots))
    | None, Some lots -> Some (Left (Qty.of_int_exn lots))
    | None, None -> None
    | Some _, Some _ -> invalid_arg "amend: two quantities"
  in
  let change =
    match (Option.map Price.of_int_exn price, amount) with
    | Some price, None -> New_price price
    | None, Some amount -> New_qty amount
    | Some price, Some amount -> New_price_and_qty (price, amount)
    | None, None -> invalid_arg "amend: nothing to change"
  in
  Order (Amend { id = Order_id.of_int_exn id; change })

let limits ?max_order_qty ?max_abs_position () =
  { max_order_qty = Option.map Qty.of_int_exn max_order_qty; max_abs_position }

let config ?collar_ticks ?max_order_qty ?max_abs_position ?(overrides = []) () =
  let overrides = List.map (fun (who, own) -> (participant who, own)) overrides in
  Set_config
    {
      collar_ticks;
      default_limits = limits ?max_order_qty ?max_abs_position ();
      overrides = Participant_map.of_seq (List.to_seq overrides);
    }

let phase change = Change_phase change
let cancel_all who = Cancel_own (participant who)
let operator_cancels who = Operator_cancel (Orders_of (participant who))
let operator_cancels_everybody = Operator_cancel Everybodys
let disable who = Disable (participant who)
let enable who = Enable (participant who)

let auction reference_price band_percent =
  Change_phase (To_auction_input { reference_price = Price.of_int_exn reference_price; band_percent })

let random_close seed window = Change_phase (To_auction_random_close { seed; window })
