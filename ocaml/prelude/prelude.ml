(* Opened in every file of the core (see core/dune). It hides parts of the standard library, so that code
   using them in the core does not compile. Jane Street's Base library works the same way.

   - (=), (<), compare, min and max work on whole numbers only. The standard ones accept any two values of
     the same type and look inside them, which is wrong for maps and easy to use by mistake.
   - No input, output, clock, randomness or environment: the same state and event always give the same result.
   - No mutable cells or containers: a state can't change after it was returned. *)

let ( = ) (a : int) b = Stdlib.( = ) a b
let ( <> ) (a : int) b = Stdlib.( <> ) a b
let ( < ) (a : int) b = Stdlib.( < ) a b
let ( > ) (a : int) b = Stdlib.( > ) a b
let ( <= ) (a : int) b = Stdlib.( <= ) a b
let ( >= ) (a : int) b = Stdlib.( >= ) a b
let compare (a : int) b = Stdlib.compare a b
let min (a : int) b = Stdlib.min a b
let max (a : int) b = Stdlib.max a b

type hidden = Not_available_in_the_core

let print_char, print_string, print_bytes, print_int, print_float, print_endline, print_newline =
  let h = Not_available_in_the_core in
  (h, h, h, h, h, h, h)

let prerr_char, prerr_string, prerr_bytes, prerr_int, prerr_float, prerr_endline, prerr_newline =
  let h = Not_available_in_the_core in
  (h, h, h, h, h, h, h)

let stdin, stdout, stderr, read_line, read_int, read_float, exit, at_exit, ref =
  let h = Not_available_in_the_core in
  (h, h, h, h, h, h, h, h, h)

let open_in, open_in_bin, open_in_gen, open_out, open_out_bin, open_out_gen =
  let h = Not_available_in_the_core in
  (h, h, h, h, h, h)

module Array = struct end
module Atomic = struct end
module Buffer = struct end
module Bytes = struct end
module Domain = struct end
module Dynarray = struct end
module Filename = struct end
module Format = struct end
module Gc = struct end
module Hashtbl = struct end
module In_channel = struct end
module Obj = struct end
module Out_channel = struct end
module Printexc = struct end
module Printf = struct end
module Queue = struct end
module Random = struct end
module Scanf = struct end
module Stack = struct end
module Sys = struct end
module Weak = struct end
module Stdlib = struct end
