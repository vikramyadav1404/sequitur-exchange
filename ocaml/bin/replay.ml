(* Usage: replay.exe <log> [--every <n>] [--reference]

   Replays a log and prints one JSON line per event with its outputs, after every n-th event the state hash (the
   same line as in a checkpoint file), then the whole state, and last its hash and how much of the log was valid.
   `npm run ocaml:diff` compares these lines with the ones of the TypeScript engine (src/replay/canonical.ts).

   --every <n>    default 100
   --reference    use the reference book and the reference uncross

   The replay ends before the first record that is damaged or not valid. Then the reason goes to stderr and the
   exit code is 1. *)

open Sequitur
open Sequitur_log

let sha256 text = Digestif.SHA256.(to_hex (digest_string text))
let line format = Printf.printf (format ^^ "\n")

let replay (module Engine : Engine.S) (log : Event_log.scan) ~every =
  let hash state = sha256 (Engine.canonical state) in
  let one state (event : Types.event) =
    let state, outputs = Engine.step state event in
    line {|{"seq":%d,"outputs":%s}|} event.seq (Canonical.outputs outputs);
    if event.seq mod every = 0 then line {|{"seq":%d,"stateHash":"%s"}|} event.seq (hash state);
    state
  in
  let last = List.fold_left one Engine.initial log.events in
  line "%s" (Engine.canonical last);
  line {|{"events":%d,"validBytes":%d,"stateHash":"%s"}|} (Engine.last_seq last) log.valid_bytes (hash last)

let () =
  let every = ref 100 and reference = ref false and logs = ref [] in
  let options =
    [
      ("--every", Arg.Set_int every, "<n> print the state hash after every n-th event (default 100)");
      ("--reference", Arg.Set reference, " use the reference book and the reference uncross");
    ]
  in
  let usage = "replay.exe <log> [--every <n>] [--reference]" in
  Arg.parse options (fun path -> logs := path :: !logs) usage;
  match !logs with
  | [ path ] when !every > 0 -> (
      let log = Event_log.scan (In_channel.with_open_bin path In_channel.input_all) in
      let engine : (module Engine.S) = if !reference then (module Engine.Reference) else (module Engine.Real) in
      replay engine log ~every:!every;
      match log.stop with
      | None -> ()
      | Some reason ->
          prerr_endline ("stopped at " ^ reason);
          exit 1)
  | _ ->
      Arg.usage options usage;
      exit 2
