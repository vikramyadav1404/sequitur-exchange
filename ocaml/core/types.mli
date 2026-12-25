(** Domain types: the OCaml side of [src/domain/types.ts]. *)

(** 2^53 - 1: up to here a JavaScript number holds every whole number exactly, so both engines stop here. *)
val largest_int : int

(** A whole number from 1 to [largest_int]. [Price], [Qty] and [Order_id] are three separate types of this kind:
    none can be used in place of another, and only [of_int] makes one. *)
module type POSITIVE = sig
  type t

  (** [None] if the number is out of range. *)
  val of_int : int -> t option

  (** For numbers that are in range by construction. Raises [Invalid_argument] otherwise. *)
  val of_int_exn : int -> t

  val to_int : t -> int
  val equal : t -> t -> bool
  val compare : t -> t -> int
  val min : t -> t -> t
  val max : t -> t -> t
end

(** Ticks. *)
module Price : POSITIVE

module Order_id : POSITIVE

(** Lots. *)
module Qty : sig
  include POSITIVE

  (** [sub a b] is [a - b], or [None] when nothing is left. So a quantity of 0 does not exist, and whoever
      subtracts has to say what happens then. *)
  val sub : t -> t -> t option
end

(** Who sent an order: 1 to 32 letters, digits, spaces, [_], [.] or [-], with no space at either end. *)
module Participant : sig
  type t

  (** [None] if the rule above is broken. *)
  val of_string : string -> t option

  val to_string : t -> string
  val equal : t -> t -> bool
  val compare : t -> t -> int

  (** Participant of orders from v1 logs, which had none. *)
  val legacy : t

  (** Does self-match prevention apply between these two? Never for [legacy]: two such orders are not known
      to come from the same trader. *)
  val is_self_match : t -> t -> bool
end

module Participant_map : Map.S with type key = Participant.t

module Side : sig
  type t = Buy | Sell

  val opposite : t -> t
  val equal : t -> t -> bool
  val to_string : t -> string
end

(** {1 Commands} *)

(** What to do when an order would trade with a resting order of the same participant. *)
type stp = Cancel_resting | Cancel_aggressing | Cancel_both | Decrement_and_cancel

(** Only a limit order can be post-only, and a market order has no price. *)
type order_kind =
  | Limit of { price : Price.t; post_only : bool }
  | Market  (** trades at any price; never rests *)
  | Ioc of { price : Price.t }  (** trades up to [price], then the rest is cancelled *)
  | Fok of { price : Price.t }  (** trades its whole quantity at prices up to [price], or nothing *)

type new_order = {
  id : Order_id.t;
  participant : Participant.t;
  side : Side.t;
  qty : Qty.t;
  stp : stp;
  kind : order_kind;
}

(** What the quantity of an amend is about. *)
type amount =
  | Whole of Qty.t  (** the whole order, with what it has filled (D87) *)
  | Left of Qty.t  (** what should be left of it; only older logs have this (D29) *)

(** An amend changes at least one of the two. *)
type change = New_price of Price.t | New_qty of amount | New_price_and_qty of Price.t * amount

(** [None]: a market order trades at any price. *)
val limit_price : order_kind -> Price.t option

(** [None]: the amend keeps the price. *)
val new_price : change -> Price.t option

(** The whole quantity of the order, if the amend names it. *)
val new_whole : change -> Qty.t option

(** The commands an order book handles. *)
type order_command =
  | New of new_order
  | Cancel of Order_id.t
  | Amend of { id : Order_id.t; change : change }

(** [None]: no limit. *)
type limits = { max_order_qty : Qty.t option; max_abs_position : int option }

(** An override replaces the limits it names for one participant. *)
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

(** Whose orders the operator cancels. *)
type whose = Everybodys | Orders_of of Participant.t

type command =
  | Order of order_command
  | Cancel_own of Participant.t  (** a participant cancels all of his open orders (D88) *)
  | Operator_cancel of whose  (** the operator does it, in any phase *)
  | Halt  (** nothing trades, and no order is taken or changed, until [Resume] *)
  | Resume
  | Disable of Participant.t  (** his orders are cancelled, and he gets no new one in until [Enable] (D92) *)
  | Enable of Participant.t
  | Set_config of risk_config
  | Change_phase of phase_change

(** A command with its place in the log: 1, 2, 3, ... The log also has a time for every event. It is not here,
    so the engine can't use it. *)
type event = { seq : int; command : command }

(** {1 Outputs} *)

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
      (** In an auction nobody is the aggressor: [maker] is the sell order, [taker] the buy order. *)
  | Cancelled of { id : Order_id.t; remaining : Qty.t; self_match : bool }
  | Ended_by_amend of { id : Order_id.t; remaining : Qty.t }
      (** Cancelled, because it had filled all that an amend asks for (D87). *)
  | Amended of { id : Order_id.t; side : Side.t; price : Price.t; qty : Qty.t; filled : int option }
      (** [qty] is what is left. [filled]: what it had filled before, if the amend names the whole order. *)
  | Reduced of { id : Order_id.t; by : Qty.t; remaining : Qty.t }
      (** Self-match prevention took lots off an order that stays alive. *)
  | Phase_changed of phase_name
  | Phase_change_rejected of { from : phase_name; target : phase_name; would_trade : bool }
      (** [would_trade]: it is refused only because the market is halted, and the end of this auction would trade (D88) *)
  | Uncrossed of (Price.t * int) option  (** price and volume; [None]: nothing could trade *)
  | Halted of { since : int }  (** the event that has halted the market: this one, or an earlier one *)
  | Resumed of { since : int option }  (** the event that had halted it; [None]: it was not halted *)
  | All_cancelled of int  (** the end of a mass cancel; so many [Cancelled] come before it *)
  | Cancel_all_rejected of reject_reason  (** all of his orders are still there *)
  | Disabled of { since : int }  (** the event that has disabled him: this one, or an earlier one *)
  | Enabled of { since : int option }  (** the event that had disabled him; [None]: he was not disabled *)

(** {1 Orders in a book} *)

type resting = {
  id : Order_id.t;
  participant : Participant.t;
  side : Side.t;
  price : Price.t;
  qty : Qty.t;  (** what is left of it *)
  filled : int;  (** what it has traded so far; this counts up to [largest_int] and no further (D87) *)
  post_only : bool;
}

(** Can an order on this side with this limit ([None]: any price) trade with a resting order at this price? *)
val crosses : Side.t -> Price.t option -> Price.t -> bool
