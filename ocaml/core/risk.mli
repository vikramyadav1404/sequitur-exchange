(** Pre-trade risk gate: the OCaml side of [src/risk/riskGate.ts]. It sits in front of the book, inside the
    engine step. The book has no risk logic. *)

open Types

type t = {
  config : risk_config;
  positions : int Participant_map.t;  (** in lots: above 0 long, below 0 short; a position of 0 has no entry *)
  last_trade_price : Price.t option;
  sent : int;
      (** All lots of all orders and amends so far, or 2^60 if there are more. Nobody can have more open than that. *)
}

val initial : t

(** Limits of one participant: what its override names, otherwise the default. *)
val limits_for : risk_config -> Participant.t -> limits

(** What the gate has to know about a new order or an amend. [price] is [None] if there is no price to check. *)
type request = {
  participant : Participant.t;
  side : Side.t;
  qty : Qty.t;  (** what would be open *)
  size : Qty.t;  (** what the largest quantity of an order is about: the whole order, if an amend names it (D87) *)
  price : Price.t option;
}

(** The reason to refuse it, or [None]. [open_qty ()] is what this participant has open on this side already;
    it is only asked for when the position limit is not far away. Whoever has no limit has the one of [largest_int]
    (D74), so no position gets larger than that. *)
val check : t -> request -> open_qty:(unit -> int) -> reject_reason option

(** Counts the lots of a command, before it is checked. *)
val after_sending : t -> order_command -> t

(** Positions and last trade price after the fills in these outputs. [taker_side] is the side of the order that
    took; in an auction fill the taker is the buy order. *)
val after_fills : t -> output list -> taker_side:Side.t -> owner:(Order_id.t -> Participant.t) -> t
