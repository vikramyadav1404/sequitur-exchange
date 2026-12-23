(** The pure engine step: the OCaml side of [src/engine/engine.ts]. *)

open Types

(** An event that is not the next one. The log or its reader is broken; no command can cause this. *)
exception Sequence_error of { expected : int; got : int }

module type S = sig
  type state

  val initial : state

  (** The state after an event, and what happened. The state that is passed in stays as it was. *)
  val step : state -> event -> state * output list

  val last_seq : state -> int
  val orders : state -> Side.t -> resting list
  val risk : state -> Risk.t

  (** The text that the state hash is computed from, byte for byte the one of [src/replay/replay.ts]. *)
  val canonical : state -> string
end

(** The engine for any order book and any uncross. *)
module Make (_ : Book_intf.S) (_ : Uncross.S) : S

module Real : S
module Reference : S
