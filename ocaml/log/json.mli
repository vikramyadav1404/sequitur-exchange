(** JSON exactly as [JSON.parse] reads it, nothing more and nothing less.

    Why not yojson: it also reads comments, [NaN], [Infinity], field names without quotes and raw control
    characters inside strings, and it refuses integers above 62 bits and half of a surrogate pair. Then the two
    engines could stop at different records of the same damaged log. *)

(** Every number is a float, as in JavaScript: [2], [2.0] and [0.2e1] are the same value. *)
type t =
  | Null
  | Bool of bool
  | Number of float
  | String of string
  | List of t list
  | Object of (string * t) list  (** in the order of the text; a name can come twice *)

(** [None]: not JSON. *)
val parse : string -> t option

(** Value of a field. If its name comes twice, the last one counts, as in JavaScript. *)
val field : (string * t) list -> string -> t option
