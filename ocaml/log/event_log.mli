(** Reading the event log: the OCaml side of the reader in [src/log/eventLog.ts]. One JSON record per line:
    - v3 [{"v":3,"seq":1,"ts":1000,"command":{...},"crc":"..."}], where [crc] is the CRC-32 of the line without
      the [crc] field. Next to [command] there can be a [ref], the sender's own number for it. It has to be a valid
      one, and then it is left out: the engine does not need it;
    - v2: the same without [crc];
    - v1: without [v], and new orders have no participant. *)

open Sequitur.Types

(** The reasons are for people. They are not always worded like the TypeScript ones. *)
val parse_line : string -> (event, string) result

type scan = {
  events : event list;  (** number 1, 2, 3, ... with no gaps *)
  valid_bytes : int;  (** length of the text that holds them *)
  stop : string option;  (** why the rest was not read; [None]: the whole text is valid *)
}

(** The longest valid prefix of a log. It ends before the first record that is cut off, damaged, not valid or
    out of order. *)
val scan : string -> scan
