(* The engine as a whole: phases, the random close, and what a step does not do. *)

open Sequitur
open Sequitur.Types
open Build

let to_input = To_auction_input { reference_price = Price.of_int_exn 100; band_percent = 5 }
let to_random_close = To_auction_random_close { seed = 7; window = 1000 }
let all_changes = [ To_pre_open; To_continuous; to_input; To_auction_no_cancel; to_random_close; To_closed ]

let run commands =
  let step state command = Engine.Real.step state { seq = Engine.Real.last_seq state + 1; command } in
  List.fold_left (fun state command -> fst (step state command)) Engine.Real.initial commands

let%expect_test "the whole transition table" =
  let show_from way =
    let state = run (List.map phase way) in
    let seq = Engine.Real.last_seq state + 1 in
    let is_allowed change =
      let _, outputs = Engine.Real.step state { seq; command = Change_phase change } in
      List.exists (function Phase_changed _ -> true | _ -> false) outputs
    in
    let names changes = List.map (fun change -> Canonical.phase_name (Phase.target change)) changes in
    (* The last change of the way is the phase we are in now; the market starts in Continuous. *)
    let here = List.hd (List.rev (names (To_continuous :: way))) in
    Printf.printf "%s -> %s\n" here (String.concat ", " (names (List.filter is_allowed all_changes)))
  in
  show_from [ To_closed; To_pre_open ];
  show_from [];
  show_from [ to_input ];
  show_from [ to_input; To_auction_no_cancel ];
  show_from [ to_input; To_auction_no_cancel; to_random_close ];
  show_from [ To_closed ];
  [%expect
    {|
    PreOpen -> Continuous
    Continuous -> AuctionInput, Closed
    AuctionInput -> AuctionNoCancel, Closed
    AuctionNoCancel -> AuctionRandomClose, Closed
    AuctionRandomClose -> Closed
    Closed -> PreOpen
    |}]

let%expect_test "the random close uses the same numbers as TypeScript" =
  let seeds = [ 0; 1; 7; 42; 123456789; 4294967295; 2147483648 ] in
  List.iter (fun seed -> Printf.printf "%d " (Phase.first_random seed)) seeds;
  print_newline ();
  List.iter
    (fun (change_seq, seed, window) -> Printf.printf "%d " (Phase.close_at ~change_seq ~seed ~window))
    [ (10, 7, 3); (10, 0, 3); (10, 42, 3); (4, 123456789, 5) ];
  [%expect {|
    1144304738 2693262067 50271532 2581720956 1107202814 3850105811 3524353788
    12 13 11 9
    |}]

let%expect_test "the band is rounded inwards and stays between 1 and the largest price" =
  List.iter
    (fun (reference, percent) ->
      let { Phase.lo; hi } = Phase.band_for (Price.of_int_exn reference) ~percent in
      Printf.printf "%d +/- %d%%: %d..%d\n" reference percent (Price.to_int lo) (Price.to_int hi))
    [ (100, 5); (99, 10); (3, 100); (1, 50); (largest_int, 3) ];
  [%expect {|
    100 +/- 5%: 95..105
    99 +/- 10%: 90..108
    3 +/- 100%: 1..6
    1 +/- 50%: 1..1
    9007199254740991 +/- 3%: 8736983277098762..9007199254740991
    |}]

let%expect_test "a step leaves the old state as it was" =
  let before = run [ buy 1 100 5; sell 2 101 5; buy 3 99 1 ] in
  let text = Engine.Real.canonical before in
  let next command = Engine.Real.step before { seq = 4; command } in
  let taken, _ = next (market_sell 4 6) in
  let cancelled, _ = next (cancel 1) in
  Printf.printf "old state changed: %b\n" (not (String.equal text (Engine.Real.canonical before)));
  Printf.printf "%s\n%s\n" (Engine.Real.canonical taken) (Engine.Real.canonical cancelled);
  [%expect {|
    old state changed: false
    {"lastSeq":4,"bids":[],"asks":[[101,[[2,5,"P2"]]]],"usedIds":[1,2,3,4],"risk":{"config":[null,null,null,[]],"positions":[["P1",6],["P2",-6]],"lastTradePrice":99},"phase":["Continuous"]}
    {"lastSeq":4,"bids":[[99,[[3,1,"P1"]]]],"asks":[[101,[[2,5,"P2"]]]],"usedIds":[1,2,3],"risk":{"config":[null,null,null,[]],"positions":[],"lastTradePrice":null},"phase":["Continuous"]}
    |}]

let%expect_test "an event that is not the next one is an error, not an output" =
  let state = run [ buy 1 100 5 ] in
  List.iter
    (fun seq ->
      match Engine.Real.step state { seq; command = cancel 1 } with
      | _ -> print_endline "accepted"
      | exception Engine.Sequence_error { expected; got } -> Printf.printf "expected %d, got %d\n" expected got)
    [ 1; 2; 3 ];
  [%expect {|
    expected 2, got 1
    accepted
    expected 2, got 3
    |}]
