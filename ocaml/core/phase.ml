open Types

type range = { lo : Price.t; hi : Price.t }
type at_auction = { id : Order_id.t; participant : Participant.t; side : Side.t; qty : Qty.t }
type stage = Input | No_cancel of range | Random_close of { range : range; close_at : int }

type auction = {
  stage : stage;
  reference_price : Price.t;
  band : range;
  at_auction : at_auction list;
}

type t = Pre_open | Continuous | Closing_auction of auction | Closed

let name phase : phase_name =
  match phase with
  | Pre_open -> Pre_open
  | Continuous -> Continuous
  | Closing_auction { stage = Input; _ } -> Auction_input
  | Closing_auction { stage = No_cancel _; _ } -> Auction_no_cancel
  | Closing_auction { stage = Random_close _; _ } -> Auction_random_close
  | Closed -> Closed

let target change : phase_name =
  match change with
  | To_pre_open -> Pre_open
  | To_continuous -> Continuous
  | To_auction_input _ -> Auction_input
  | To_auction_no_cancel -> Auction_no_cancel
  | To_auction_random_close _ -> Auction_random_close
  | To_closed -> Closed

let limits_now auction =
  match auction.stage with Input -> auction.band | No_cancel range | Random_close { range; _ } -> range

let band_for reference ~percent =
  let reference = Price.to_int reference in
  let distance = reference * percent / 100 in
  let lo = max 1 (reference - distance) and hi = min largest_int (reference + distance) in
  { lo = Price.of_int_exn lo; hi = Price.of_int_exn hi }

let first_random seed =
  let bits32 = 0xffff_ffff in
  let mul a b = (a * b) land bits32 in
  let t = (seed + 0x6d2b_79f5) land bits32 in
  let t = mul (t lxor (t lsr 15)) (t lor 1) in
  let t = t lxor ((t + mul (t lxor (t lsr 7)) (t lor 61)) land bits32) in
  t lxor (t lsr 14)

let close_at ~change_seq ~seed ~window = change_seq + 1 + (first_random seed mod window)
