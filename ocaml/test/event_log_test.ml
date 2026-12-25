(* The log reader: what it reads, and what it refuses. *)

open Sequitur_log

let show line =
  match Event_log.parse_line line with
  | Ok event -> Printf.printf "%d: %s\n" event.seq (Story.show_command event.command)
  | Error reason -> Printf.printf "refused: %s\n" reason

(** A v2 record around a command. *)
let v2 command = Printf.sprintf {|{"v":2,"seq":1,"ts":1000,"command":%s}|} command

(** The line of a v3 record with the checksum that belongs to it. *)
let with_checksum body =
  String.sub body 0 (String.length body - 1) ^ Printf.sprintf {|,"crc":"%s"}|} (Crc32.hex body)

let%expect_test "all three versions" =
  show {|{"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"side":"Buy","price":100,"qty":5}}|};
  show (v2 {|{"type":"NewLimit","orderId":1,"participant":"bob","side":"Buy","price":100,"qty":5,"postOnly":true}|});
  let body = {|{"v":3,"seq":7,"ts":1000,"command":{"type":"Cancel","orderId":1}}|} in
  let v3 crc = String.sub body 0 (String.length body - 1) ^ Printf.sprintf {|,"crc":"%s"}|} crc in
  show (v3 (Crc32.hex body));
  show (v3 "00000000");
  show body;
  Printf.printf "crc32 of 123456789: %s\n" (Crc32.hex "123456789");
  [%expect {|
    1: buy #1 5@100 [legacy]
    1: post-only buy #1 5@100 [bob]
    7: cancel #1
    refused: checksum mismatch
    refused: v3 records have a checksum, older ones do not
    crc32 of 123456789: cbf43926
    |}]

let%expect_test "a v3 record can have a ref: 1 to 32 letters, digits, _ or -; the engine does not get it" =
  let cancel = {|"command":{"type":"Cancel","orderId":1}|} in
  let v3 ref = show (with_checksum (Printf.sprintf {|{"v":3,"seq":1,"ts":1000,"ref":%s,%s}|} ref cancel)) in
  List.iter v3 [ {|"a"|}; {|"azAZ09_-"|}; Printf.sprintf "%S" (String.make 32 'a') ];
  List.iter v3 [ {|""|}; {|"a b"|}; {|"a.b"|}; Printf.sprintf "%S" (String.make 33 'a'); "7"; "null" ];
  show (Printf.sprintf {|{"v":2,"seq":1,"ts":1000,"ref":"a",%s}|} cancel);
  show (Printf.sprintf {|{"seq":1,"ts":1000,"ref":"a",%s}|} cancel);
  [%expect {|
    1: cancel #1
    1: cancel #1
    1: cancel #1
    refused: wrong value for ref
    refused: wrong value for ref
    refused: wrong value for ref
    refused: wrong value for ref
    refused: wrong value for ref
    refused: wrong value for ref
    refused: unexpected field: ref
    refused: unexpected field: ref
    |}]

let%expect_test "every command" =
  List.iter
    (fun command -> show (v2 command))
    [
      {|{"type":"NewMarket","orderId":1,"participant":"P1","side":"Buy","qty":5,"stp":"CancelBoth"}|};
      {|{"type":"NewIOC","orderId":1,"participant":"P1","side":"Buy","price":100,"qty":5}|};
      {|{"type":"NewFOK","orderId":1,"participant":"P1","side":"Sell","price":100,"qty":5}|};
      {|{"type":"Amend","orderId":1,"newPrice":101}|};
      {|{"type":"Amend","orderId":1,"newPrice":101,"newQty":2}|};
      {|{"type":"Amend","orderId":1,"newPrice":101,"newTotalQty":10}|};
      {|{"type":"Amend","orderId":1,"newTotalQty":10}|};
      {|{"type":"Amend","orderId":1,"newTotalQty":10,"newQty":2}|};
      {|{"type":"Amend","orderId":1,"newTotalQty":0}|};
      {|{"type":"Amend","orderId":1}|};
      {|{"type":"ConfigSet","config":{"collarTicks":5,"overrides":[{"participant":"bob","maxOrderQty":3}]}}|};
      {|{"type":"ConfigSet","config":{"overrides":[{"participant":"bob"},{"participant":"bob"}]}}|};
      {|{"type":"PhaseChange","to":"AuctionInput","referencePrice":100,"bandPercent":1}|};
      {|{"type":"PhaseChange","to":"AuctionInput","referencePrice":100,"bandPercent":100}|};
      {|{"type":"PhaseChange","to":"AuctionInput","referencePrice":100,"bandPercent":0}|};
      {|{"type":"PhaseChange","to":"AuctionInput","referencePrice":100,"bandPercent":101}|};
      {|{"type":"PhaseChange","to":"AuctionRandomClose","seed":0,"window":5}|};
      {|{"type":"PhaseChange","to":"AuctionRandomClose","seed":4294967295,"window":1}|};
      {|{"type":"PhaseChange","to":"AuctionRandomClose","seed":-1,"window":5}|};
      {|{"type":"PhaseChange","to":"AuctionRandomClose","seed":4294967296,"window":5}|};
      {|{"type":"PhaseChange","to":"AuctionRandomClose","seed":7,"window":0}|};
      {|{"type":"PhaseChange","to":"Closed"}|};
      {|{"type":"PhaseChange","to":"Lunch"}|};
      {|{"type":"toString","orderId":1}|};
    ];
  [%expect {|
    1: market buy #1 5 stp=CancelBoth
    1: ioc buy #1 5@100
    1: fok sell #1 5@100 [P1]
    1: amend #1 price=101
    1: amend #1 price=101 qty=2
    1: amend #1 price=101 whole=10
    1: amend #1 whole=10
    refused: an Amend has newTotalQty or newQty, not both
    refused: wrong value for newTotalQty
    refused: an Amend needs newPrice or newTotalQty
    1: config {"collarTicks":5,"overrides":[{"participant":"bob","maxOrderQty":3}]}
    refused: a participant is listed twice
    1: phase AuctionInput ref=100 band=1%
    1: phase AuctionInput ref=100 band=100%
    refused: wrong value for bandPercent
    refused: wrong value for bandPercent
    1: phase AuctionRandomClose seed=0 window=5
    1: phase AuctionRandomClose seed=4294967295 window=1
    refused: wrong value for seed
    refused: wrong value for seed
    refused: wrong value for window
    1: phase Closed
    refused: unknown phase Lunch
    refused: unknown type toString
    |}]

let%expect_test "a halt and a mass cancel: whose orders are cancelled is always in the record" =
  List.iter
    (fun command -> show (v2 command))
    [
      {|{"type":"Halt"}|};
      {|{"type":"Resume"}|};
      {|{"type":"CancelAll","participant":"bob"}|};
      {|{"type":"OperatorCancel","participant":"bob"}|};
      {|{"type":"OperatorCancel","everybody":true}|};
      {|{"type":"Halt","participant":"bob"}|};
      {|{"type":"Resume","since":1}|};
      {|{"type":"CancelAll"}|};
      {|{"type":"CancelAll","everybody":true}|};
      {|{"type":"CancelAll","participant":""}|};
      {|{"type":"OperatorCancel"}|};
      {|{"type":"OperatorCancel","everybody":false}|};
      {|{"type":"OperatorCancel","everybody":1}|};
      {|{"type":"OperatorCancel","participant":"bob","everybody":true}|};
      {|{"type":"OperatorCancel","participant":7}|};
    ];
  [%expect {|
    1: halt
    1: resume
    1: cancel all orders of bob
    1: operator cancels all orders of bob
    1: operator cancels all orders of everybody
    refused: unexpected field: participant
    refused: unexpected field: since
    refused: missing field: participant
    refused: unexpected field: everybody
    refused: wrong value for participant
    refused: missing field: participant
    refused: wrong value for everybody
    refused: wrong value for everybody
    refused: unexpected field: participant
    refused: wrong value for participant
    |}]

let%expect_test "v1 has no participants and no newer commands" =
  let v1 command = Printf.sprintf {|{"seq":1,"ts":1000,"command":%s}|} command in
  show (v1 {|{"type":"NewMarket","orderId":1,"side":"Buy","qty":5,"participant":"P1"}|});
  show (v1 {|{"type":"NewMarket","orderId":1,"side":"Buy","qty":5,"stp":"CancelBoth"}|});
  show (v1 {|{"type":"Amend","orderId":1,"newQty":2}|});
  show (v1 {|{"type":"PhaseChange","to":"Closed"}|});
  show (v1 {|{"type":"Halt"}|});
  show (v1 {|{"type":"OperatorCancel","everybody":true}|});
  [%expect {|
    refused: unexpected field: participant
    refused: unexpected field: stp
    refused: unknown type Amend
    refused: unknown type PhaseChange
    refused: unknown type Halt
    refused: unknown type OperatorCancel
    |}]

let%expect_test "a number may be written in any JSON way, but it has to be whole and in range" =
  let cancel id = show (v2 (Printf.sprintf {|{"type":"Cancel","orderId":%s}|} id)) in
  List.iter cancel [ "2"; "2.0"; "0.2e1"; "20E-1"; "9007199254740991" ];
  List.iter cancel [ "2.5"; "0"; "-2"; "9007199254740992"; "1e400"; {|"2"|}; "null"; "02"; "+2"; ".2e1"; "2."; "NaN" ];
  [%expect {|
    1: cancel #2
    1: cancel #2
    1: cancel #2
    1: cancel #2
    1: cancel #9007199254740991
    refused: wrong value for orderId
    refused: wrong value for orderId
    refused: wrong value for orderId
    refused: wrong value for orderId
    refused: wrong value for orderId
    refused: wrong value for orderId
    refused: wrong value for orderId
    refused: not a JSON object
    refused: not a JSON object
    refused: not a JSON object
    refused: not a JSON object
    refused: not a JSON object
    |}]

let%expect_test "only JSON is read, and a field that is written twice counts once, the last time" =
  List.iter
    (fun line ->
      match Json.parse line with
      | None -> print_endline "not JSON"
      | Some (Json.Object fields) -> (
          match Json.field fields "a" with
          | Some (Json.Number a) -> Printf.printf "a = %g\n" a
          | Some (Json.String a) -> Printf.printf "a = %S\n" a
          | Some (Json.Null | Json.Bool _ | Json.List _ | Json.Object _) | None -> print_endline "other")
      | Some (Json.Null | Json.Bool _ | Json.Number _ | Json.String _ | Json.List _) -> print_endline "other")
    [
      " { \"a\" : 1 ,\r\n\t\"b\" : [ true , false , null , { } , [ ] ] } ";
      {|{"a":1,"a":2}|};
      {|{"\u0061":"P\u0031\n\/\u004A\u004b"}|};
      {|{"a":"\ud83d"}|};
      {|{"a":1,}|};
      {|{a:1}|};
      {|{"a":1} x|};
      {|{"a":1/* no */}|};
      "{\"a\":\"tab\t\"}";
      {|{"a":"open|};
      {|{"a":"\x41"}|};
      {|{"a":"\u00|};
      {|{"a":trua}|};
      {|{"a";1}|};
      {|["a"}|};
      "";
      "true";
      "12";
    ];
  [%expect {|
    a = 1
    a = 2
    a = "P1\n/JK"
    a = "\239\191\189"
    not JSON
    not JSON
    not JSON
    not JSON
    not JSON
    not JSON
    not JSON
    not JSON
    not JSON
    not JSON
    not JSON
    not JSON
    other
    other
    |}]

let%expect_test "a participant is 1 to 32 characters of a small set, without a space at the ends" =
  let ok name = Option.is_some (Sequitur.Types.Participant.of_string name) in
  List.iter
    (fun name -> Printf.printf "%b " (ok name))
    [ "P0"; "a"; "a b"; "x_.-9"; String.make 32 'a'; ""; " a"; "a "; "a\n"; "a/b"; "\195\169"; String.make 33 'a' ];
  [%expect {| true true true true true false false false false false false false |}]

let%expect_test "a scan stops at the first record that is not right" =
  let line seq = Printf.sprintf {|{"v":2,"seq":%d,"ts":1,"command":{"type":"Cancel","orderId":1}}|} seq ^ "\n" in
  let scan text =
    let { Event_log.events; valid_bytes; stop } = Event_log.scan text in
    Printf.printf "%d event(s), %d bytes: %s\n" (List.length events) valid_bytes (Option.value stop ~default:"all of it")
  in
  scan "";
  scan (line 1 ^ line 2);
  scan (line 1 ^ line 3);
  scan (line 1 ^ "\n" ^ line 2);
  scan (line 1 ^ String.trim (line 2));
  [%expect {|
    0 event(s), 0 bytes: all of it
    2 event(s), 126 bytes: all of it
    1 event(s), 63 bytes: record 2: has seq 3
    1 event(s), 63 bytes: record 2: not a JSON object
    1 event(s), 63 bytes: record 2: cut off (no newline at its end)
    |}]
