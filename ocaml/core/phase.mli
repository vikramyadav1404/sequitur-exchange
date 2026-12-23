(** Trading phases: the OCaml side of [src/auction/phase.ts].

    [Pre_open -> Continuous -> Closing_auction (Input -> No_cancel -> Random_close) -> Closed -> Pre_open]; the
    market can also go to [Closed] from [Continuous] and from every stage of the auction. *)

open Types

(** Both ends are allowed. *)
type range = { lo : Price.t; hi : Price.t }

(** A market order that waits for the uncross. It has no price, so it is not in the book. *)
type at_auction = { id : Order_id.t; participant : Participant.t; side : Side.t; qty : Qty.t }

(** After [Input], new limit orders have to be inside [range]. *)
type stage = Input | No_cancel of range | Random_close of { range : range; close_at : int }

type auction = {
  stage : stage;
  reference_price : Price.t;
  band : range;  (** limit prices allowed in [Input] *)
  at_auction : at_auction list;  (** oldest first *)
}

type t = Pre_open | Continuous | Closing_auction of auction | Closed

val name : t -> phase_name
val target : phase_change -> phase_name

(** Limit prices that the auction accepts now. *)
val limits_now : auction -> range

(** Reference price +/- percent, rounded inwards to whole ticks, never below 1 or above the largest price. *)
val band_for : Price.t -> percent:int -> range

(** First output of the random generator mulberry32 for this seed: 32 bits, as in the TypeScript engine. *)
val first_random : int -> int

(** The auction closes at the first event with this sequence number: 1 to [window] events after the change. *)
val close_at : change_seq:int -> seed:int -> window:int -> int
