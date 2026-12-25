(* An amend names the whole order, with what it has filled (D87): the stories of test/stories/amendWhole.stories.test.ts. *)

open Sequitur.Types
open Build

let%expect_test "W1. the fill comes first: of 8 lots in all, 5 are filled, so 3 are left" =
  Story.book [ buy 1 100 10; sell 2 100 5; amend 1 ~whole:8; sell 3 100 20 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. sell #2 5@100
       Accepted #2
       Fill #1 <- #2 5@100
       | ---------
       | BID 100 | #1:5
    3. amend #1 whole=8
       Amended #1 -> 3@100, 5 filled before
       | ---------
       | BID 100 | #1:3
    4. sell #3 20@100
       Accepted #3
       Fill #1 <- #3 3@100
       | ASK 100 | #3:17
       | ---------
    |}]

let%expect_test "W2. the amend comes first: in the end the same 8 lots are bought" =
  Story.book [ buy 1 100 10; amend 1 ~whole:8; sell 2 100 5; sell 3 100 20 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. amend #1 whole=8
       Amended #1 -> 8@100, 0 filled before
       | ---------
       | BID 100 | #1:8
    3. sell #2 5@100
       Accepted #2
       Fill #1 <- #2 5@100
       | ---------
       | BID 100 | #1:3
    4. sell #3 20@100
       Accepted #3
       Fill #1 <- #3 3@100
       | ASK 100 | #3:17
       | ---------
    |}]

let%expect_test "W3. several fills, before the amend and after it, and then another amend" =
  Story.book
    [ buy 1 100 10; sell 2 100 2; sell 3 100 3; amend 1 ~whole:9; sell 4 100 1; amend 1 ~whole:7; sell 5 100 20 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. sell #2 2@100
       Accepted #2
       Fill #1 <- #2 2@100
       | ---------
       | BID 100 | #1:8
    3. sell #3 3@100
       Accepted #3
       Fill #1 <- #3 3@100
       | ---------
       | BID 100 | #1:5
    4. amend #1 whole=9
       Amended #1 -> 4@100, 5 filled before
       | ---------
       | BID 100 | #1:4
    5. sell #4 1@100
       Accepted #4
       Fill #1 <- #4 1@100
       | ---------
       | BID 100 | #1:3
    6. amend #1 whole=7
       Amended #1 -> 1@100, 6 filled before
       | ---------
       | BID 100 | #1:1
    7. sell #5 20@100
       Accepted #5
       Fill #1 <- #5 1@100
       | ASK 100 | #5:19
       | ---------
    |}]

let%expect_test "W4. a larger order: it loses its place, also if it has less left than when it was sent" =
  Story.book [ buy 1 100 10; buy 2 100 1; sell 3 100 6; amend 1 ~whole:12; sell 4 100 3 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. buy #2 1@100
       Accepted #2
       | ---------
       | BID 100 | #1:10 #2:1
    3. sell #3 6@100
       Accepted #3
       Fill #1 <- #3 6@100
       | ---------
       | BID 100 | #1:4 #2:1
    4. amend #1 whole=12
       Amended #1 -> 6@100, 6 filled before
       | ---------
       | BID 100 | #2:1 #1:6
    5. sell #4 3@100
       Accepted #4
       Fill #2 <- #4 1@100
       Fill #1 <- #4 2@100
       | ---------
       | BID 100 | #1:4
    |}]

let%expect_test "W5. a smaller order keeps its place, also after a fill" =
  Story.book [ buy 1 100 10; buy 2 100 1; sell 3 100 6; amend 1 ~whole:9; sell 4 100 3 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. buy #2 1@100
       Accepted #2
       | ---------
       | BID 100 | #1:10 #2:1
    3. sell #3 6@100
       Accepted #3
       Fill #1 <- #3 6@100
       | ---------
       | BID 100 | #1:4 #2:1
    4. amend #1 whole=9
       Amended #1 -> 3@100, 6 filled before
       | ---------
       | BID 100 | #1:3 #2:1
    5. sell #4 3@100
       Accepted #4
       Fill #1 <- #4 3@100
       | ---------
       | BID 100 | #2:1
    |}]

let%expect_test "W6. fewer lots than are filled already: a trade can't be taken back, but the rest is cancelled" =
  Story.book [ buy 1 100 10; sell 2 100 6; amend 1 ~whole:5; sell 3 100 1 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. sell #2 6@100
       Accepted #2
       Fill #1 <- #2 6@100
       | ---------
       | BID 100 | #1:4
    3. amend #1 whole=5
       Cancelled #1 (4 left) [by its amend]
       | (empty book)
    4. sell #3 1@100
       Accepted #3
       | ASK 100 | #3:1
       | ---------
    |}]

let%expect_test "W7. exactly as many as are filled: the same, and a new price does not matter then" =
  Story.book [ buy 1 100 10; sell 2 100 6; sell 3 105 9; amend 1 ~whole:6 ~price:105 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. sell #2 6@100
       Accepted #2
       Fill #1 <- #2 6@100
       | ---------
       | BID 100 | #1:4
    3. sell #3 9@105
       Accepted #3
       | ASK 105 | #3:9
       | ---------
       | BID 100 | #1:4
    4. amend #1 price=105 whole=6
       Cancelled #1 (4 left) [by its amend]
       | ASK 105 | #3:9
       | ---------
    |}]

let%expect_test "W8. an order that is filled stays finished, also if the amend asks for more" =
  Story.book [ buy 1 100 10; sell 2 100 10; amend 1 ~whole:15; amend 1 ~whole:5; sell 3 100 1 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. sell #2 10@100
       Accepted #2
       Fill #1 <- #2 10@100
       | (empty book)
    3. amend #1 whole=15
       Rejected #1 (unknown orderId)
       | (empty book)
    4. amend #1 whole=5
       Rejected #1 (unknown orderId)
       | (empty book)
    5. sell #3 1@100
       Accepted #3
       | ASK 100 | #3:1
       | ---------
    |}]

let%expect_test "W9. an amend and a cancel cross: whichever comes first, nothing is left in the end" =
  Story.book [ buy 1 100 10; sell 2 100 4; cancel 1; amend 1 ~whole:12 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. sell #2 4@100
       Accepted #2
       Fill #1 <- #2 4@100
       | ---------
       | BID 100 | #1:6
    3. cancel #1
       Cancelled #1 (6 left)
       | (empty book)
    4. amend #1 whole=12
       Rejected #1 (unknown orderId)
       | (empty book)
    |}];
  Story.book [ buy 1 100 10; sell 2 100 4; amend 1 ~whole:12; cancel 1 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. sell #2 4@100
       Accepted #2
       Fill #1 <- #2 4@100
       | ---------
       | BID 100 | #1:6
    3. amend #1 whole=12
       Amended #1 -> 8@100, 4 filled before
       | ---------
       | BID 100 | #1:8
    4. cancel #1
       Cancelled #1 (8 left)
       | (empty book)
    |}]

let%expect_test "W10. the same amend twice: the second one changes nothing, whatever has been filled between them" =
  Story.book [ buy 1 100 10; buy 2 100 5; amend 1 ~whole:8; sell 3 100 3; amend 1 ~whole:8; sell 4 100 6 ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. buy #2 5@100
       Accepted #2
       | ---------
       | BID 100 | #1:10 #2:5
    3. amend #1 whole=8
       Amended #1 -> 8@100, 0 filled before
       | ---------
       | BID 100 | #1:8 #2:5
    4. sell #3 3@100
       Accepted #3
       Fill #1 <- #3 3@100
       | ---------
       | BID 100 | #1:5 #2:5
    5. amend #1 whole=8
       Amended #1 -> 5@100, 3 filled before
       | ---------
       | BID 100 | #1:5 #2:5
    6. sell #4 6@100
       Accepted #4
       Fill #1 <- #4 5@100
       Fill #2 <- #4 1@100
       | ---------
       | BID 100 | #2:4
    |}]

let%expect_test "W11. a new price that crosses: it trades what is left of the whole and rests the remainder, and the next amend counts that trade, too" =
  Story.book [ buy 1 99 10; sell 2 99 4; sell 3 101 2; amend 1 ~whole:9 ~price:101; amend 1 ~whole:8 ];
  [%expect {|
    1. buy #1 10@99
       Accepted #1
       | --------
       | BID 99 | #1:10
    2. sell #2 4@99
       Accepted #2
       Fill #1 <- #2 4@99
       | --------
       | BID 99 | #1:6
    3. sell #3 2@101
       Accepted #3
       | ASK 101 | #3:2
       | ---------
       | BID  99 | #1:6
    4. amend #1 price=101 whole=9
       Amended #1 -> 5@101, 4 filled before
       Fill #3 <- #1 2@101
       | ---------
       | BID 101 | #1:3
    5. amend #1 whole=8
       Amended #1 -> 2@101, 6 filled before
       | ---------
       | BID 101 | #1:2
    |}]

let%expect_test "W12. only a new price: the whole order stays as large as it was" =
  Story.book [ buy 1 99 10; sell 2 99 4; amend 1 ~price:100; amend 1 ~whole:10; sell 3 100 20 ];
  [%expect {|
    1. buy #1 10@99
       Accepted #1
       | --------
       | BID 99 | #1:10
    2. sell #2 4@99
       Accepted #2
       Fill #1 <- #2 4@99
       | --------
       | BID 99 | #1:6
    3. amend #1 price=100
       Amended #1 -> 6@100
       | ---------
       | BID 100 | #1:6
    4. amend #1 whole=10
       Amended #1 -> 6@100, 4 filled before
       | ---------
       | BID 100 | #1:6
    5. sell #3 20@100
       Accepted #3
       Fill #1 <- #3 6@100
       | ASK 100 | #3:14
       | ---------
    |}]

let%expect_test "W13. lots that DecrementAndCancel takes away make the order itself smaller; they are not filled" =
  Story.book
    [
      buy 1 100 10;
      sell 2 100 2;
      sell 3 100 3 ~by:"P1" ~stp:Decrement_and_cancel;
      amend 1 ~whole:7;
      amend 1 ~whole:6;
    ];
  [%expect {|
    1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    2. sell #2 2@100
       Accepted #2
       Fill #1 <- #2 2@100
       | ---------
       | BID 100 | #1:8
    3. sell #3 3@100 [P1] stp=DecrementAndCancel
       Accepted #3
       Reduced #1 by 3 (5 left) [self-match]
       Cancelled #3 (3 left) [self-match]
       | ---------
       | BID 100 | #1:5
    4. amend #1 whole=7
       Amended #1 -> 5@100, 2 filled before
       | ---------
       | BID 100 | #1:5
    5. amend #1 whole=6
       Amended #1 -> 4@100, 2 filled before
       | ---------
       | BID 100 | #1:4
    |}]

let%expect_test "W14. a post-only order stays post-only, but an amend that ends it is no trade" =
  Story.book
    [ post_buy 1 99 10; sell 2 99 4; sell 3 101 5; amend 1 ~whole:9 ~price:101; amend 1 ~whole:4 ~price:101 ];
  [%expect {|
    1. post-only buy #1 10@99
       Accepted #1
       | --------
       | BID 99 | #1:10
    2. sell #2 4@99
       Accepted #2
       Fill #1 <- #2 4@99
       | --------
       | BID 99 | #1:6
    3. sell #3 5@101
       Accepted #3
       | ASK 101 | #3:5
       | ---------
       | BID  99 | #1:6
    4. amend #1 price=101 whole=9
       Rejected #1 (post-only would cross)
       | ASK 101 | #3:5
       | ---------
       | BID  99 | #1:6
    5. amend #1 price=101 whole=4
       Cancelled #1 (6 left) [by its amend]
       | ASK 101 | #3:5
       | ---------
    |}]

let%expect_test "E1. the largest quantity of an order is about the whole order, so nobody gets beyond it in steps" =
  Story.engine
    [ config ~max_order_qty:10 (); buy 1 100 10; sell 2 100 9; amend 1 ~whole:11; amend 1 ~whole:10 ];
  [%expect {|
    e1. config {"maxOrderQty":10}
       | (empty book)
    e2. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    e3. sell #2 9@100
       Accepted #2
       Fill #1 <- #2 9@100
       | ---------
       | BID 100 | #1:1
    e4. amend #1 whole=11
       Rejected #1 (risk: order qty above limit)
       | ---------
       | BID 100 | #1:1
    e5. amend #1 whole=10
       Amended #1 -> 1@100, 9 filled before
       | ---------
       | BID 100 | #1:1
    positions [["P1",9],["P2",-9]] last trade 100
    |}]

let%expect_test "E2. the position limit is about what is left" =
  Story.engine
    [ config ~max_abs_position:10 (); buy 1 100 10; sell 2 100 4; amend 1 ~whole:11; amend 1 ~whole:10 ];
  [%expect {|
    e1. config {"maxAbsPosition":10}
       | (empty book)
    e2. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    e3. sell #2 4@100
       Accepted #2
       Fill #1 <- #2 4@100
       | ---------
       | BID 100 | #1:6
    e4. amend #1 whole=11
       Rejected #1 (risk: position limit)
       | ---------
       | BID 100 | #1:6
    e5. amend #1 whole=10
       Amended #1 -> 6@100, 4 filled before
       | ---------
       | BID 100 | #1:6
    positions [["P1",4],["P2",-4]] last trade 100
    |}]

let%expect_test "E3. if nothing would be left, no limit is asked: neither the quantity, nor the collar, nor the position" =
  Story.engine
    [
      buy 1 100 10;
      sell 2 100 6;
      config ~max_order_qty:1 ~max_abs_position:1 ~collar_ticks:1 ();
      amend 1 ~whole:7;
      amend 1 ~whole:6 ~price:150;
    ];
  [%expect {|
    e1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    e2. sell #2 6@100
       Accepted #2
       Fill #1 <- #2 6@100
       | ---------
       | BID 100 | #1:4
    e3. config {"collarTicks":1,"maxOrderQty":1,"maxAbsPosition":1}
       | ---------
       | BID 100 | #1:4
    e4. amend #1 whole=7
       Rejected #1 (risk: order qty above limit)
       | ---------
       | BID 100 | #1:4
    e5. amend #1 price=150 whole=6
       Cancelled #1 (4 left) [by its amend]
       | (empty book)
    positions [["P1",6],["P2",-6]] last trade 100
    |}]

let%expect_test "E4. in the auction the same rules hold, and nothing trades before its end" =
  Story.engine
    [
      buy 1 100 10;
      sell 2 100 4;
      auction 100 5;
      amend 1 ~whole:6 ~price:99;
      amend 1 ~whole:12 ~price:110;
      amend 1 ~whole:4 ~price:110;
      buy 3 101 5;
      amend 3 ~whole:7;
      sell 4 101 6;
      phase To_closed;
    ];
  [%expect {|
    e1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    e2. sell #2 4@100
       Accepted #2
       Fill #1 <- #2 4@100
       | ---------
       | BID 100 | #1:6
    e3. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | ---------
       | BID 100 | #1:6
    e4. amend #1 price=99 whole=6
       Amended #1 -> 2@99, 4 filled before
       | --------
       | BID 99 | #1:2
    e5. amend #1 price=110 whole=12
       Rejected #1 (outside auction price limit)
       | --------
       | BID 99 | #1:2
    e6. amend #1 price=110 whole=4
       Cancelled #1 (2 left) [by its amend]
       | (empty book)
    e7. buy #3 5@101
       Accepted #3
       | ---------
       | BID 101 | #3:5
    e8. amend #3 whole=7
       Amended #3 -> 7@101, 0 filled before
       | ---------
       | BID 101 | #3:7
    e9. sell #4 6@101
       Accepted #4
       | ASK 101 | #4:6
       | ---------
       | BID 101 | #3:7
    e10. phase Closed
       Uncrossed at 101, volume 6
       Fill (auction) sell #4 / buy #3 6@101
       Phase -> Closed
       | ---------
       | BID 101 | #3:1
    positions [["P1",10],["P2",-10]] last trade 101
    |}]

let%expect_test "E5. the phase comes first: where amends are refused, one that would end the order is refused as well" =
  Story.engine
    [
      buy 1 100 10;
      sell 2 100 4;
      auction 100 5;
      phase To_auction_no_cancel;
      amend 1 ~whole:4;
      phase To_closed;
      amend 1 ~whole:4;
      phase To_pre_open;
      amend 1 ~whole:4;
      phase To_continuous;
      amend 1 ~whole:4;
    ];
  [%expect {|
    e1. buy #1 10@100
       Accepted #1
       | ---------
       | BID 100 | #1:10
    e2. sell #2 4@100
       Accepted #2
       Fill #1 <- #2 4@100
       | ---------
       | BID 100 | #1:6
    e3. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | ---------
       | BID 100 | #1:6
    e4. phase AuctionNoCancel
       Phase -> AuctionNoCancel
       | ---------
       | BID 100 | #1:6
    e5. amend #1 whole=4
       Rejected #1 (wrong phase)
       | ---------
       | BID 100 | #1:6
    e6. phase Closed
       Uncrossed: nothing can trade
       Phase -> Closed
       | ---------
       | BID 100 | #1:6
    e7. amend #1 whole=4
       Rejected #1 (wrong phase)
       | ---------
       | BID 100 | #1:6
    e8. phase PreOpen
       Phase -> PreOpen
       | ---------
       | BID 100 | #1:6
    e9. amend #1 whole=4
       Rejected #1 (wrong phase)
       | ---------
       | BID 100 | #1:6
    e10. phase Continuous
       Phase -> Continuous
       | ---------
       | BID 100 | #1:6
    e11. amend #1 whole=4
       Cancelled #1 (6 left) [by its amend]
       | (empty book)
    positions [["P1",4],["P2",-4]] last trade 100
    |}]

let%expect_test "E6. an at-auction order has no price and is not in the book: it can only be cancelled" =
  Story.engine [ auction 100 5; market_buy 1 5; amend 1 ~whole:3; cancel 1 ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. market buy #1 5
       Accepted #1
       | (empty book)
    e3. amend #1 whole=3
       Rejected #1 (unknown orderId)
       | (empty book)
    e4. cancel #1
       Cancelled #1 (5 left)
       | (empty book)
    positions [] last trade -
    |}]
