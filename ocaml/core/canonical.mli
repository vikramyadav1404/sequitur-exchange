(** Outputs and state as text, byte for byte as the TypeScript engine writes them ([src/replay/canonical.ts] and
    [canonicalState] in [src/replay/replay.ts]). *)

open Types

val phase_name : phase_name -> string
val reject_reason : reject_reason -> string

(** Outputs of one event as a JSON array. *)
val outputs : output list -> string

(** The state as JSON; the state hash is the SHA-256 of this text. Both order lists are best price first, then
    oldest first; [used_ids] is sorted. [tells_filled]: what the orders have filled is in it, too (D87).
    [halted_at]: the event that has halted the market, if it is halted (D88). [disabled]: who gets no order in, and
    since which event (D92). *)
val state :
  last_seq:int ->
  buys:resting list ->
  sells:resting list ->
  used_ids:Order_id.t list ->
  risk:Risk.t ->
  phase:Phase.t ->
  tells_filled:bool ->
  halted_at:int option ->
  disabled:int Participant_map.t ->
  string
