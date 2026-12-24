(* The risk gate: the stories of test/risk/risk.test.ts and riskGate.test.ts. *)

open Build

let%expect_test "R1. max order qty: the default limit and a per-participant override" =
  Story.engine
    [
      config ~max_order_qty:5 ~overrides:[ ("alice", limits ~max_order_qty:2 ()) ] (); buy 1 100 6;
      buy 2 100 5; buy 3 100 3 ~by:"alice"; buy 4 100 2 ~by:"alice";
    ];
  [%expect {|
    e1. config {"maxOrderQty":5,"overrides":[{"participant":"alice","maxOrderQty":2}]}
       | (empty book)
    e2. buy #1 6@100
       Rejected #1 (risk: order qty above limit)
       | (empty book)
    e3. buy #2 5@100
       Accepted #2
       | ---------
       | BID 100 | #2:5
    e4. buy #3 3@100 [alice]
       Rejected #3 (risk: order qty above limit)
       | ---------
       | BID 100 | #2:5
    e5. buy #4 2@100 [alice]
       Accepted #4
       | ---------
       | BID 100 | #2:5 #4:2
    positions [] last trade -
    |}]

let%expect_test "R2. price collar around the last trade; no collar before the first trade; market orders are not collar-checked" =
  Story.engine
    [
      config ~collar_ticks:2 (); sell 1 150 1; buy 2 150 1; buy 3 147 1; buy 4 148 1; sell 5 153 1;
      sell 6 160 1 ~by:"bob"; market_buy 7 1;
    ];
  [%expect {|
    e1. config {"collarTicks":2}
       | (empty book)
    e2. sell #1 1@150
       Accepted #1
       | ASK 150 | #1:1
       | ---------
    e3. buy #2 1@150
       Accepted #2
       Fill #1 <- #2 1@150
       | (empty book)
    e4. buy #3 1@147
       Rejected #3 (risk: price outside collar)
       | (empty book)
    e5. buy #4 1@148
       Accepted #4
       | ---------
       | BID 148 | #4:1
    e6. sell #5 1@153
       Rejected #5 (risk: price outside collar)
       | ---------
       | BID 148 | #4:1
    e7. sell #6 1@160 [bob]
       Rejected #6 (risk: price outside collar)
       | ---------
       | BID 148 | #4:1
    e8. market buy #7 1
       Accepted #7
       Cancelled #7 (1 left)
       | ---------
       | BID 148 | #4:1
    positions [["P1",1],["P2",-1]] last trade 150
    |}]

let%expect_test "R3. position limit counts open orders as if they filled" =
  Story.engine
    [
      config ~max_abs_position:5 (); buy 1 100 3; buy 2 99 2; buy 3 98 1; sell 4 100 3 ~by:"bob";
      sell 5 101 4;
    ];
  [%expect {|
    e1. config {"maxAbsPosition":5}
       | (empty book)
    e2. buy #1 3@100
       Accepted #1
       | ---------
       | BID 100 | #1:3
    e3. buy #2 2@99
       Accepted #2
       | ---------
       | BID 100 | #1:3
       | BID  99 | #2:2
    e4. buy #3 1@98
       Rejected #3 (risk: position limit)
       | ---------
       | BID 100 | #1:3
       | BID  99 | #2:2
    e5. sell #4 3@100 [bob]
       Accepted #4
       Fill #1 <- #4 3@100
       | --------
       | BID 99 | #2:2
    e6. sell #5 4@101
       Accepted #5
       | ASK 101 | #5:4
       | ---------
       | BID  99 | #2:2
    positions [["P1",3],["bob",-3]] last trade 100
    |}]

let%expect_test "R4. a risk-rejected order burns no id; cancels are never blocked" =
  Story.engine [ buy 1 100 9; config ~max_order_qty:3 (); buy 2 100 9; buy 2 100 1; cancel 1 ];
  [%expect {|
    e1. buy #1 9@100
       Accepted #1
       | ---------
       | BID 100 | #1:9
    e2. config {"maxOrderQty":3}
       | ---------
       | BID 100 | #1:9
    e3. buy #2 9@100
       Rejected #2 (risk: order qty above limit)
       | ---------
       | BID 100 | #1:9
    e4. buy #2 1@100
       Accepted #2
       | ---------
       | BID 100 | #1:9 #2:1
    e5. cancel #1
       Cancelled #1 (9 left)
       | ---------
       | BID 100 | #2:1
    positions [] last trade -
    |}]

let%expect_test "R5. amends are checked too: new qty, new price against the collar, and the position" =
  Story.engine
    [
      config ~collar_ticks:1 ~max_order_qty:4 ~max_abs_position:6 (); sell 1 100 1 ~by:"bob"; buy 2 100 1;
      buy 3 99 2; amend 3 ~qty:5; amend 3 ~price:97; amend 3 ~qty:4; buy 4 99 2;
    ];
  [%expect {|
    e1. config {"collarTicks":1,"maxOrderQty":4,"maxAbsPosition":6}
       | (empty book)
    e2. sell #1 1@100 [bob]
       Accepted #1
       | ASK 100 | #1:1
       | ---------
    e3. buy #2 1@100
       Accepted #2
       Fill #1 <- #2 1@100
       | (empty book)
    e4. buy #3 2@99
       Accepted #3
       | --------
       | BID 99 | #3:2
    e5. amend #3 qty=5
       Rejected #3 (risk: order qty above limit)
       | --------
       | BID 99 | #3:2
    e6. amend #3 price=97
       Rejected #3 (risk: price outside collar)
       | --------
       | BID 99 | #3:2
    e7. amend #3 qty=4
       Amended #3 -> 4@99
       | --------
       | BID 99 | #3:4
    e8. buy #4 2@99
       Rejected #4 (risk: position limit)
       | --------
       | BID 99 | #3:4
    positions [["P1",1],["bob",-1]] last trade 100
    |}]

let%expect_test "R6. a later ConfigSet replaces the whole config" =
  Story.engine [ config ~max_order_qty:1 (); ioc_buy 1 100 2; config ~collar_ticks:3 (); ioc_buy 2 100 2 ];
  [%expect {|
    e1. config {"maxOrderQty":1}
       | (empty book)
    e2. ioc buy #1 2@100
       Rejected #1 (risk: order qty above limit)
       | (empty book)
    e3. config {"collarTicks":3}
       | (empty book)
    e4. ioc buy #2 2@100
       Accepted #2
       Cancelled #2 (2 left)
       | (empty book)
    positions [] last trade -
    |}]

let%expect_test "R7. another participant's open orders don't count toward my position limit" =
  Story.engine
    [
      config ~max_abs_position:3 (); buy 1 100 3 ~by:"bob"; buy 2 100 3 ~by:"alice"; buy 3 99 1 ~by:"alice";
    ];
  [%expect {|
    e1. config {"maxAbsPosition":3}
       | (empty book)
    e2. buy #1 3@100 [bob]
       Accepted #1
       | ---------
       | BID 100 | #1:3
    e3. buy #2 3@100 [alice]
       Accepted #2
       | ---------
       | BID 100 | #1:3 #2:3
    e4. buy #3 1@99 [alice]
       Rejected #3 (risk: position limit)
       | ---------
       | BID 100 | #1:3 #2:3
    positions [] last trade -
    |}]

let%expect_test "R8. the sell side of a position limit: selling from a long position is allowed until short beyond the limit" =
  Story.engine
    [
      config ~max_abs_position:5 (); sell 1 100 3 ~by:"bob"; buy 2 100 3 ~by:"alice";
      sell 3 101 7 ~by:"alice"; sell 4 101 2 ~by:"alice";
    ];
  [%expect {|
    e1. config {"maxAbsPosition":5}
       | (empty book)
    e2. sell #1 3@100 [bob]
       Accepted #1
       | ASK 100 | #1:3
       | ---------
    e3. buy #2 3@100 [alice]
       Accepted #2
       Fill #1 <- #2 3@100
       | (empty book)
    e4. sell #3 7@101 [alice]
       Accepted #3
       | ASK 101 | #3:7
       | ---------
    e5. sell #4 2@101 [alice]
       Rejected #4 (risk: position limit)
       | ASK 101 | #3:7
       | ---------
    positions [["alice",3],["bob",-3]] last trade 100
    |}]

let%expect_test "R9. whoever is beyond a limit that was lowered can come back in steps of any size, and get no further away" =
  Story.engine
    [
      buy 1 100 10 ~by:"bob"; sell 2 100 10 ~by:"alice"; config ~max_abs_position:5 (); sell 3 101 1 ~by:"alice";
      buy 4 99 2 ~by:"alice"; buy 5 101 1 ~by:"bob"; sell 6 99 2 ~by:"bob"; buy 7 98 14 ~by:"alice";
      buy 8 98 13 ~by:"alice";
    ];
  [%expect {|
    e1. buy #1 10@100 [bob]
       Accepted #1
       | ---------
       | BID 100 | #1:10
    e2. sell #2 10@100 [alice]
       Accepted #2
       Fill #1 <- #2 10@100
       | (empty book)
    e3. config {"maxAbsPosition":5}
       | (empty book)
    e4. sell #3 1@101 [alice]
       Rejected #3 (risk: position limit)
       | (empty book)
    e5. buy #4 2@99 [alice]
       Accepted #4
       | --------
       | BID 99 | #4:2
    e6. buy #5 1@101 [bob]
       Rejected #5 (risk: position limit)
       | --------
       | BID 99 | #4:2
    e7. sell #6 2@99 [bob]
       Accepted #6
       Fill #4 <- #6 2@99
       | (empty book)
    e8. buy #7 14@98 [alice]
       Rejected #7 (risk: position limit)
       | (empty book)
    e9. buy #8 13@98 [alice]
       Accepted #8
       | --------
       | BID 98 | #8:13
    positions [["alice",-8],["bob",8]] last trade 99
    |}]

let%expect_test "R10. without a limit nobody gets beyond 2^53 - 1 lots, so every position stays exact" =
  Story.engine
    [
      sell 1 100 9007199254740991 ~by:"alice"; buy 2 100 9007199254740991 ~by:"bob"; sell 3 100 1 ~by:"alice";
      buy 4 100 1 ~by:"bob"; buy 5 100 2 ~by:"alice"; sell 6 100 2 ~by:"bob"; sell 7 101 2 ~by:"alice";
      sell 8 101 1 ~by:"alice";
    ];
  [%expect {|
    e1. sell #1 9007199254740991@100 [alice]
       Accepted #1
       | ASK 100 | #1:9007199254740991
       | ---------
    e2. buy #2 9007199254740991@100 [bob]
       Accepted #2
       Fill #1 <- #2 9007199254740991@100
       | (empty book)
    e3. sell #3 1@100 [alice]
       Rejected #3 (risk: position limit)
       | (empty book)
    e4. buy #4 1@100 [bob]
       Rejected #4 (risk: position limit)
       | (empty book)
    e5. buy #5 2@100 [alice]
       Accepted #5
       | ---------
       | BID 100 | #5:2
    e6. sell #6 2@100 [bob]
       Accepted #6
       Fill #5 <- #6 2@100
       | (empty book)
    e7. sell #7 2@101 [alice]
       Accepted #7
       | ASK 101 | #7:2
       | ---------
    e8. sell #8 1@101 [alice]
       Rejected #8 (risk: position limit)
       | ASK 101 | #7:2
       | ---------
    positions [["alice",-9007199254740989],["bob",9007199254740989]] last trade 100
    |}]
