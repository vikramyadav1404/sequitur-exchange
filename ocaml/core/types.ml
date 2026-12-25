let largest_int = (1 lsl 53) - 1

module type POSITIVE = sig
  type t

  val of_int : int -> t option
  val of_int_exn : int -> t
  val to_int : t -> int
  val equal : t -> t -> bool
  val compare : t -> t -> int
  val min : t -> t -> t
  val max : t -> t -> t
end

module Positive = struct
  type t = int

  let of_int n = if 1 <= n && n <= largest_int then Some n else None
  let of_int_exn n = match of_int n with Some n -> n | None -> invalid_arg ("out of range: " ^ string_of_int n)
  let to_int n = n
  let equal = ( = )
  let compare = compare
  let min = min
  let max = max
end

module Price = Positive
module Order_id = Positive

module Qty = struct
  include Positive

  let sub a b = if a > b then Some (a - b) else None
end

module Participant = struct
  type t = string

  let is_word_char = function
    | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '.' | '-' -> true
    | _ -> false

  let of_string s =
    let length = String.length s in
    let ends_ok = length >= 1 && is_word_char s.[0] && is_word_char s.[length - 1] in
    if ends_ok && length <= 32 && String.for_all (fun c -> is_word_char c || Char.equal c ' ') s then Some s
    else None

  let to_string s = s
  let equal = String.equal
  let compare = String.compare
  let legacy = "legacy"
  let is_self_match a b = equal a b && not (equal a legacy)
end

module Participant_map = Map.Make (Participant)

module Side = struct
  type t = Buy | Sell

  let opposite = function Buy -> Sell | Sell -> Buy
  let equal a b = match (a, b) with Buy, Buy | Sell, Sell -> true | Buy, Sell | Sell, Buy -> false
  let to_string = function Buy -> "Buy" | Sell -> "Sell"
end

type stp = Cancel_resting | Cancel_aggressing | Cancel_both | Decrement_and_cancel

type order_kind =
  | Limit of { price : Price.t; post_only : bool }
  | Market
  | Ioc of { price : Price.t }
  | Fok of { price : Price.t }

type new_order = {
  id : Order_id.t;
  participant : Participant.t;
  side : Side.t;
  qty : Qty.t;
  stp : stp;
  kind : order_kind;
}

type amount = Whole of Qty.t | Left of Qty.t
type change = New_price of Price.t | New_qty of amount | New_price_and_qty of Price.t * amount

let limit_price = function Limit { price; _ } | Ioc { price } | Fok { price } -> Some price | Market -> None
let new_price = function New_price price | New_price_and_qty (price, _) -> Some price | New_qty _ -> None

let new_whole = function
  | New_qty (Whole qty) | New_price_and_qty (_, Whole qty) -> Some qty
  | New_price _ | New_qty (Left _) | New_price_and_qty (_, Left _) -> None

type order_command =
  | New of new_order
  | Cancel of Order_id.t
  | Amend of { id : Order_id.t; change : change }

type limits = { max_order_qty : Qty.t option; max_abs_position : int option }

type risk_config = {
  collar_ticks : int option;
  default_limits : limits;
  overrides : limits Participant_map.t;
}

type phase_change =
  | To_pre_open
  | To_continuous
  | To_auction_input of { reference_price : Price.t; band_percent : int }
  | To_auction_no_cancel
  | To_auction_random_close of { seed : int; window : int }
  | To_closed

type whose = Everybodys | Orders_of of Participant.t

type command =
  | Order of order_command
  | Cancel_own of Participant.t
  | Operator_cancel of whose
  | Halt
  | Resume
  | Disable of Participant.t
  | Enable of Participant.t
  | Set_config of risk_config
  | Change_phase of phase_change

type event = { seq : int; command : command }

type reject_reason =
  | Duplicate_order_id
  | Unknown_order_id
  | Post_only_would_cross
  | Risk_max_order_qty
  | Risk_price_collar
  | Risk_position
  | Wrong_phase
  | Market_halted
  | Trader_disabled
  | Outside_auction_limit

type phase_name = Pre_open | Continuous | Auction_input | Auction_no_cancel | Auction_random_close | Closed

type output =
  | Accepted of Order_id.t
  | Rejected of Order_id.t * reject_reason
  | Fill of { maker : Order_id.t; taker : Order_id.t; price : Price.t; qty : Qty.t; auction : bool }
  | Cancelled of { id : Order_id.t; remaining : Qty.t; self_match : bool }
  | Ended_by_amend of { id : Order_id.t; remaining : Qty.t }
  | Amended of { id : Order_id.t; side : Side.t; price : Price.t; qty : Qty.t; filled : int option }
  | Reduced of { id : Order_id.t; by : Qty.t; remaining : Qty.t }
  | Phase_changed of phase_name
  | Phase_change_rejected of { from : phase_name; target : phase_name; would_trade : bool }
  | Uncrossed of (Price.t * int) option
  | Halted of { since : int }
  | Resumed of { since : int option }
  | All_cancelled of int
  | Cancel_all_rejected of reject_reason
  | Disabled of { since : int }
  | Enabled of { since : int option }

type resting = {
  id : Order_id.t;
  participant : Participant.t;
  side : Side.t;
  price : Price.t;
  qty : Qty.t;
  filled : int;
  post_only : bool;
}

let crosses (side : Side.t) limit maker_price =
  match (side, limit) with
  | _, None -> true
  | Buy, Some limit -> Price.compare maker_price limit <= 0
  | Sell, Some limit -> Price.compare maker_price limit >= 0
