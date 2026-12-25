(* Trading phases and the closing auction: the stories of test/auction/auction.test.ts and rules.test.ts. *)

open Sequitur.Types
open Build

let%expect_test "A1. phases accept only their commands; an illegal phase change is rejected" =
  Story.engine
    [
      buy 1 100 2; phase To_closed; buy 2 100 1; amend 1 ~qty:1; phase To_continuous; phase To_pre_open;
      cancel 1; buy 3 99 1; phase To_continuous; buy 4 99 1;
    ];
  [%expect {|
    e1. buy #1 2@100
       Accepted #1
       | ---------
       | BID 100 | #1:2
    e2. phase Closed
       Phase -> Closed
       | ---------
       | BID 100 | #1:2
    e3. buy #2 1@100
       Rejected #2 (wrong phase)
       | ---------
       | BID 100 | #1:2
    e4. amend #1 qty=1
       Rejected #1 (wrong phase)
       | ---------
       | BID 100 | #1:2
    e5. phase Continuous
       PhaseChange Closed -> Continuous rejected
       | ---------
       | BID 100 | #1:2
    e6. phase PreOpen
       Phase -> PreOpen
       | ---------
       | BID 100 | #1:2
    e7. cancel #1
       Cancelled #1 (2 left)
       | (empty book)
    e8. buy #3 1@99
       Rejected #3 (wrong phase)
       | (empty book)
    e9. phase Continuous
       Phase -> Continuous
       | (empty book)
    e10. buy #4 1@99
       Accepted #4
       | --------
       | BID 99 | #4:1
    positions [] last trade -
    |}]

let%expect_test "A2. auction input: limit orders inside the band rest WITHOUT matching (the book may cross); IOC, FOK and post-only are refused" =
  Story.engine
    [
      auction 100 5; buy 1 104 3; sell 2 98 2; sell 3 106 1; buy 4 94 1; ioc_sell 5 100 1; fok_buy 6 100 1;
      post_buy 7 99 1;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 3@104
       Accepted #1
       | ---------
       | BID 104 | #1:3
    e3. sell #2 2@98
       Accepted #2
       | ASK  98 | #2:2
       | ---------
       | BID 104 | #1:3
    e4. sell #3 1@106
       Rejected #3 (outside auction price limit)
       | ASK  98 | #2:2
       | ---------
       | BID 104 | #1:3
    e5. buy #4 1@94
       Rejected #4 (outside auction price limit)
       | ASK  98 | #2:2
       | ---------
       | BID 104 | #1:3
    e6. ioc sell #5 1@100
       Rejected #5 (wrong phase)
       | ASK  98 | #2:2
       | ---------
       | BID 104 | #1:3
    e7. fok buy #6 1@100
       Rejected #6 (wrong phase)
       | ASK  98 | #2:2
       | ---------
       | BID 104 | #1:3
    e8. post-only buy #7 1@99
       Rejected #7 (wrong phase)
       | ASK  98 | #2:2
       | ---------
       | BID 104 | #1:3
    positions [] last trade -
    |}]

let%expect_test "A3. cancel and amend are allowed in Input; in NoCancel new limits must lie between the lowest ask and the highest bid" =
  Story.engine
    [
      auction 100 10; buy 1 103 3; sell 2 99 2; market_buy 3 2; cancel 3; amend 1 ~price:102;
      phase To_auction_no_cancel; cancel 1; amend 1 ~qty:1; buy 4 98 1; sell 5 101 1;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 3@103
       Accepted #1
       | ---------
       | BID 103 | #1:3
    e3. sell #2 2@99
       Accepted #2
       | ASK  99 | #2:2
       | ---------
       | BID 103 | #1:3
    e4. market buy #3 2
       Accepted #3
       | ASK  99 | #2:2
       | ---------
       | BID 103 | #1:3
    e5. cancel #3
       Cancelled #3 (2 left)
       | ASK  99 | #2:2
       | ---------
       | BID 103 | #1:3
    e6. amend #1 price=102
       Amended #1 -> 3@102
       | ASK  99 | #2:2
       | ---------
       | BID 102 | #1:3
    e7. phase AuctionNoCancel
       Phase -> AuctionNoCancel
       | ASK  99 | #2:2
       | ---------
       | BID 102 | #1:3
    e8. cancel #1
       Rejected #1 (wrong phase)
       | ASK  99 | #2:2
       | ---------
       | BID 102 | #1:3
    e9. amend #1 qty=1
       Rejected #1 (wrong phase)
       | ASK  99 | #2:2
       | ---------
       | BID 102 | #1:3
    e10. buy #4 1@98
       Rejected #4 (outside auction price limit)
       | ASK  99 | #2:2
       | ---------
       | BID 102 | #1:3
    e11. sell #5 1@101
       Accepted #5
       | ASK 101 | #5:1
       | ASK  99 | #2:2
       | ---------
       | BID 102 | #1:3
    positions [] last trade -
    |}]

let%expect_test "A4. an early close uncrosses at one price; unfilled at-auction orders are cancelled; positions follow the fills" =
  Story.engine
    [
      buy 9 90 1 ~by:"dave"; auction 100 10; buy 1 102 4 ~by:"alice"; market_buy 2 3 ~by:"bob";
      sell 3 99 5 ~by:"carol"; market_sell 4 1 ~by:"erin"; phase To_closed;
    ];
  [%expect {|
    e1. buy #9 1@90 [dave]
       Accepted #9
       | --------
       | BID 90 | #9:1
    e2. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
       | --------
       | BID 90 | #9:1
    e3. buy #1 4@102 [alice]
       Accepted #1
       | ---------
       | BID 102 | #1:4
       | BID  90 | #9:1
    e4. market buy #2 3 [bob]
       Accepted #2
       | ---------
       | BID 102 | #1:4
       | BID  90 | #9:1
    e5. sell #3 5@99 [carol]
       Accepted #3
       | ASK  99 | #3:5
       | ---------
       | BID 102 | #1:4
       | BID  90 | #9:1
    e6. market sell #4 1 [erin]
       Accepted #4
       | ASK  99 | #3:5
       | ---------
       | BID 102 | #1:4
       | BID  90 | #9:1
    e7. phase Closed
       Uncrossed at 102, volume 6
       Fill (auction) sell #4 / buy #2 1@102
       Fill (auction) sell #3 / buy #2 2@102
       Fill (auction) sell #3 / buy #1 3@102
       Phase -> Closed
       | ---------
       | BID 102 | #1:1
       | BID  90 | #9:1
    positions [["alice",3],["bob",3],["carol",-5],["erin",-1]] last trade 102
    |}]

let%expect_test "A5. the random close falls at a seeded event: the uncross happens before that event, which then sees Closed" =
  Printf.printf "closeAt %d\n" (Sequitur.Phase.close_at ~change_seq:6 ~seed:42 ~window:3);
  Story.engine
    [
      auction 100 10; buy 1 101 2; sell 2 100 2; phase To_auction_no_cancel; buy 3 100 1; random_close 42 3;
      sell 4 100 1; sell 5 100 1; sell 6 100 1; sell 7 100 1;
    ];
  [%expect {|
    closeAt 7
    e1. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 2@101
       Accepted #1
       | ---------
       | BID 101 | #1:2
    e3. sell #2 2@100
       Accepted #2
       | ASK 100 | #2:2
       | ---------
       | BID 101 | #1:2
    e4. phase AuctionNoCancel
       Phase -> AuctionNoCancel
       | ASK 100 | #2:2
       | ---------
       | BID 101 | #1:2
    e5. buy #3 1@100
       Accepted #3
       | ASK 100 | #2:2
       | ---------
       | BID 101 | #1:2
       | BID 100 | #3:1
    e6. phase AuctionRandomClose seed=42 window=3
       Phase -> AuctionRandomClose
       | ASK 100 | #2:2
       | ---------
       | BID 101 | #1:2
       | BID 100 | #3:1
    e7. sell #4 1@100
       Uncrossed at 101, volume 2
       Fill (auction) sell #2 / buy #1 2@101
       Phase -> Closed
       Rejected #4 (wrong phase)
       | ---------
       | BID 100 | #3:1
    e8. sell #5 1@100
       Rejected #5 (wrong phase)
       | ---------
       | BID 100 | #3:1
    e9. sell #6 1@100
       Rejected #6 (wrong phase)
       | ---------
       | BID 100 | #3:1
    e10. sell #7 1@100
       Rejected #7 (wrong phase)
       | ---------
       | BID 100 | #3:1
    positions [["P1",2],["P2",-2]] last trade 101
    |}]

let%expect_test "A6. an auction with nothing to match uncrosses with no trades; the waiting at-auction order is cancelled" =
  Story.engine [ auction 100 10; buy 1 99 1; market_buy 2 1; phase To_closed ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 1@99
       Accepted #1
       | --------
       | BID 99 | #1:1
    e3. market buy #2 1
       Accepted #2
       | --------
       | BID 99 | #1:1
    e4. phase Closed
       Uncrossed: nothing can trade
       Cancelled #2 (1 left)
       Phase -> Closed
       | --------
       | BID 99 | #1:1
    positions [] last trade -
    |}]

let%expect_test "A8. in continuous trading an order never trades with one of the same trader; in the uncross it does, whatever its mode says, and only what he trades with others changes his position" =
  Story.engine
    [
      buy 1 100 4; sell 2 100 1 ~by:"P1" ~stp:Cancel_aggressing; auction 100 5; sell 3 100 1; market_sell 4 1 ~by:"P1";
      sell 5 99 2 ~by:"P1" ~stp:Cancel_both; phase To_closed;
    ];
  [%expect {|
    e1. buy #1 4@100
       Accepted #1
       | ---------
       | BID 100 | #1:4
    e2. sell #2 1@100 [P1] stp=CancelAggressing
       Accepted #2
       Cancelled #2 (1 left) [self-match]
       | ---------
       | BID 100 | #1:4
    e3. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | ---------
       | BID 100 | #1:4
    e4. sell #3 1@100
       Accepted #3
       | ASK 100 | #3:1
       | ---------
       | BID 100 | #1:4
    e5. market sell #4 1 [P1]
       Accepted #4
       | ASK 100 | #3:1
       | ---------
       | BID 100 | #1:4
    e6. sell #5 2@99 [P1] stp=CancelBoth
       Accepted #5
       | ASK 100 | #3:1
       | ASK  99 | #5:2
       | ---------
       | BID 100 | #1:4
    e7. phase Closed
       Uncrossed at 100, volume 4
       Fill (auction) sell #4 / buy #1 1@100
       Fill (auction) sell #5 / buy #1 2@100
       Fill (auction) sell #3 / buy #1 1@100
       Phase -> Closed
       | (empty book)
    positions [["P1",1],["P2",-1]] last trade 100
    |}]

let%expect_test "B1. a second RandomClose while in RandomClose is rejected; with seed 7 the close falls two events later" =
  Story.outcomes
    [
      auction 100 10; buy 1 101 1; sell 2 100 1; phase To_auction_no_cancel; random_close 7 3;
      random_close 7 3; buy 3 100 1;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
    e2. buy #1 1@101
       Accepted #1
    e3. sell #2 1@100
       Accepted #2
    e4. phase AuctionNoCancel
       Phase -> AuctionNoCancel
    e5. phase AuctionRandomClose seed=7 window=3
       Phase -> AuctionRandomClose
    e6. phase AuctionRandomClose seed=7 window=3
       PhaseChange AuctionRandomClose -> AuctionRandomClose rejected
    e7. buy #3 1@100
       Uncrossed at 100, volume 1
       Fill (auction) sell #2 / buy #1 1@100
       Phase -> Closed
       Rejected #3 (wrong phase)
    positions [["P1",1],["P2",-1]] last trade 100
    |}]

let%expect_test "B2. the band is inclusive at both ends; amends outside the band are refused" =
  Story.outcomes
    [
      auction 100 5; buy 1 105 1; sell 2 95 1; amend 1 ~price:106; amend 1 ~price:94; amend 2 ~price:105;
      amend 1 ~price:95;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
    e2. buy #1 1@105
       Accepted #1
    e3. sell #2 1@95
       Accepted #2
    e4. amend #1 price=106
       Rejected #1 (outside auction price limit)
    e5. amend #1 price=94
       Rejected #1 (outside auction price limit)
    e6. amend #2 price=105
       Amended #2 -> 1@105
    e7. amend #1 price=95
       Amended #1 -> 1@95
    positions [] last trade -
    |}]

let%expect_test "B3. if one side is empty at the end of Input, NoCancel keeps the stage-1 band" =
  Story.outcomes [ auction 100 5; buy 1 101 1; phase To_auction_no_cancel; sell 2 95 1; sell 3 94 1 ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
    e2. buy #1 1@101
       Accepted #1
    e3. phase AuctionNoCancel
       Phase -> AuctionNoCancel
    e4. sell #2 1@95
       Accepted #2
    e5. sell #3 1@94
       Rejected #3 (outside auction price limit)
    positions [] last trade -
    |}]

let%expect_test "B4. risk limits apply in the auction too, counting waiting at-auction orders" =
  Story.outcomes
    [
      config ~max_order_qty:3 ~max_abs_position:4 (); auction 100 10; market_buy 1 3; buy 2 100 2;
      buy 3 100 1; sell 4 100 9; amend 3 ~qty:5;
    ];
  [%expect {|
    e1. config {"maxOrderQty":3,"maxAbsPosition":4}
    e2. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
    e3. market buy #1 3
       Accepted #1
    e4. buy #2 2@100
       Rejected #2 (risk: position limit)
    e5. buy #3 1@100
       Accepted #3
    e6. sell #4 9@100
       Rejected #4 (risk: order qty above limit)
    e7. amend #3 qty=5
       Rejected #3 (risk: order qty above limit)
    positions [] last trade -
    |}]

let%expect_test "B6. only the participant's own at-auction orders on the same side count toward its position limit; an at-auction order above the qty limit is refused" =
  Story.outcomes
    [
      config ~max_order_qty:3 ~max_abs_position:3 (); auction 100 10; market_buy 1 3 ~by:"bob";
      sell 2 100 3 ~by:"alice"; buy 3 100 3 ~by:"alice"; market_buy 4 4 ~by:"carol";
    ];
  [%expect {|
    e1. config {"maxOrderQty":3,"maxAbsPosition":3}
    e2. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
    e3. market buy #1 3 [bob]
       Accepted #1
    e4. sell #2 3@100 [alice]
       Accepted #2
    e5. buy #3 3@100 [alice]
       Accepted #3
    e6. market buy #4 4 [carol]
       Rejected #4 (risk: order qty above limit)
    positions [] last trade -
    |}]

let%expect_test "B8. an at-auction order with an id that was used before is refused, also if that order is gone" =
  Story.outcomes
    [ buy 1 99 1; auction 100 10; market_buy 1 1; market_buy 2 1; market_buy 2 3; cancel 2; market_buy 2 1 ];
  [%expect {|
    e1. buy #1 1@99
       Accepted #1
    e2. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
    e3. market buy #1 1
       Rejected #1 (duplicate orderId)
    e4. market buy #2 1
       Accepted #2
    e5. market buy #2 3
       Rejected #2 (duplicate orderId)
    e6. cancel #2
       Cancelled #2 (1 left)
    e7. market buy #2 1
       Rejected #2 (duplicate orderId)
    positions [] last trade -
    |}]

let%expect_test "B7. cancelling one at-auction order leaves the others waiting for the uncross" =
  Story.outcomes [ auction 100 10; market_buy 1 1; market_buy 2 1; sell 3 100 2; cancel 1; phase To_closed ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
    e2. market buy #1 1
       Accepted #1
    e3. market buy #2 1
       Accepted #2
    e4. sell #3 2@100
       Accepted #3
    e5. cancel #1
       Cancelled #1 (1 left)
    e6. phase Closed
       Uncrossed at 100, volume 1
       Fill (auction) sell #3 / buy #2 1@100
       Phase -> Closed
    positions [["P1",1],["P2",-1]] last trade 100
    |}]

let%expect_test "B5. in Input a cancel works on limit orders and on at-auction orders; cancelled orders take no part in the uncross" =
  Story.outcomes
    [
      auction 100 10; buy 1 100 2; market_buy 2 2; sell 3 100 4; cancel 1; cancel 2; phase To_closed;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=10%
       Phase -> AuctionInput
    e2. buy #1 2@100
       Accepted #1
    e3. market buy #2 2
       Accepted #2
    e4. sell #3 4@100
       Accepted #3
    e5. cancel #1
       Cancelled #1 (2 left)
    e6. cancel #2
       Cancelled #2 (2 left)
    e7. phase Closed
       Uncrossed: nothing can trade
       Phase -> Closed
    positions [] last trade -
    |}]
