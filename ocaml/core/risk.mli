(** Pre-trade risk gate: the OCaml side of [src/risk/riskGate.ts]. It sits in front of the book, inside the
    engine step. The book has no risk logic. *)

open Types

type t = {
  config : risk_config;
  positions : int Participant_map.t;  (** in lots: above 0 long, below 0 short; a position of 0 has no entry *)
  last_trade_price : Price.t option;
}

val initial : t

(** Limits of one participant: what its override names, otherwise the default. *)
val limits_for : risk_config -> Participant.t -> limits

(** What the gate has to know about a new order or an amend. [price] is [None] if there is no price to check. *)
type request = { participant : Participant.t; side : Side.t; qty : Qty.t; price : Price.t option }

(** The reason to refuse it, or [None]. [open_qty ()] is what this participant has open on this side already;
    it is only asked for when a position limit applies. *)
val check : t -> request -> open_qty:(unit -> int) -> reject_reason option

(** Positions and last trade price after the fills in these outputs. [taker_side] is the side of the order that
    took; in an auction fill the taker is the buy order. *)
val after_fills : t -> output list -> taker_side:Side.t -> owner:(Order_id.t -> Participant.t) -> t
