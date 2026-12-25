(* A halt, and cancelling all orders at once (D88): the stories of test/stories/halt.stories.test.ts. *)

open Sequitur.Types
open Build

(** The next event closes the auction. *)
let closes_next = random_close 1 1

let%expect_test "H1. no order is taken and none is changed, but everybody can cancel; then the market goes on with the book as it was" =
  Story.engine
    [
      buy 1 99 5; sell 2 101 5; Halt; buy 3 101 5; market_sell 4 1; ioc_buy 5 101 1; amend 1 ~whole:3; cancel 2;
      Resume; sell 6 99 2;
    ];
  [%expect {|
    e1. buy #1 5@99
       Accepted #1
       | --------
       | BID 99 | #1:5
    e2. sell #2 5@101
       Accepted #2
       | ASK 101 | #2:5
       | ---------
       | BID  99 | #1:5
    e3. halt
       Halted since e3
       | ASK 101 | #2:5
       | ---------
       | BID  99 | #1:5
    e4. buy #3 5@101
       Rejected #3 (market halted)
       | ASK 101 | #2:5
       | ---------
       | BID  99 | #1:5
    e5. market sell #4 1
       Rejected #4 (market halted)
       | ASK 101 | #2:5
       | ---------
       | BID  99 | #1:5
    e6. ioc buy #5 1@101
       Rejected #5 (market halted)
       | ASK 101 | #2:5
       | ---------
       | BID  99 | #1:5
    e7. amend #1 whole=3
       Rejected #1 (market halted)
       | ASK 101 | #2:5
       | ---------
       | BID  99 | #1:5
    e8. cancel #2
       Cancelled #2 (5 left)
       | --------
       | BID 99 | #1:5
    e9. resume
       Resumed, it was halted since e3
       | --------
       | BID 99 | #1:5
    e10. sell #6 2@99
       Accepted #6
       Fill #1 <- #6 2@99
       | --------
       | BID 99 | #1:3
    positions [["P1",2],["P2",-2]] last trade 99
    |}]

let%expect_test "H2. a second halt and a second resume change nothing, and they say so" =
  Story.engine [ Resume; Halt; buy 1 100 1; Halt; Resume; Resume; buy 1 100 1 ];
  [%expect {|
    e1. resume
       Resumed, but it was not halted
       | (empty book)
    e2. halt
       Halted since e2
       | (empty book)
    e3. buy #1 1@100
       Rejected #1 (market halted)
       | (empty book)
    e4. halt
       Halted since e2
       | (empty book)
    e5. resume
       Resumed, it was halted since e2
       | (empty book)
    e6. resume
       Resumed, but it was not halted
       | (empty book)
    e7. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    positions [] last trade -
    |}]

let%expect_test "H3. it lies on top of the phase: the operator can change the phase and the limits, and the market stays halted" =
  Story.engine
    [
      buy 1 100 5; Halt; phase To_closed; buy 2 100 1; phase To_pre_open; config ~max_order_qty:3 ();
      phase To_continuous; sell 3 100 1; Resume; sell 4 100 4; sell 5 100 3;
    ];
  [%expect {|
    e1. buy #1 5@100
       Accepted #1
       | ---------
       | BID 100 | #1:5
    e2. halt
       Halted since e2
       | ---------
       | BID 100 | #1:5
    e3. phase Closed
       Phase -> Closed
       | ---------
       | BID 100 | #1:5
    e4. buy #2 1@100
       Rejected #2 (market halted)
       | ---------
       | BID 100 | #1:5
    e5. phase PreOpen
       Phase -> PreOpen
       | ---------
       | BID 100 | #1:5
    e6. config {"maxOrderQty":3}
       | ---------
       | BID 100 | #1:5
    e7. phase Continuous
       Phase -> Continuous
       | ---------
       | BID 100 | #1:5
    e8. sell #3 1@100
       Rejected #3 (market halted)
       | ---------
       | BID 100 | #1:5
    e9. resume
       Resumed, it was halted since e2
       | ---------
       | BID 100 | #1:5
    e10. sell #4 4@100
       Rejected #4 (risk: order qty above limit)
       | ---------
       | BID 100 | #1:5
    e11. sell #5 3@100
       Accepted #5
       Fill #1 <- #5 3@100
       | ---------
       | BID 100 | #1:2
    positions [["P1",3],["P2",-3]] last trade 100
    |}]

let%expect_test "H4. an auction does not end with trades in a halted market; after the halt it does" =
  Story.engine
    [
      auction 100 5; buy 1 102 5; market_sell 2 3; Halt; buy 3 100 1; phase To_closed; Resume; phase To_closed;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 5@102
       Accepted #1
       | ---------
       | BID 102 | #1:5
    e3. market sell #2 3
       Accepted #2
       | ---------
       | BID 102 | #1:5
    e4. halt
       Halted since e4
       | ---------
       | BID 102 | #1:5
    e5. buy #3 1@100
       Rejected #3 (market halted)
       | ---------
       | BID 102 | #1:5
    e6. phase Closed
       PhaseChange AuctionInput -> Closed rejected: it would trade, and the market is halted
       | ---------
       | BID 102 | #1:5
    e7. resume
       Resumed, it was halted since e4
       | ---------
       | BID 102 | #1:5
    e8. phase Closed
       Uncrossed at 102, volume 3
       Fill (auction) sell #2 / buy #1 3@102
       Phase -> Closed
       | ---------
       | BID 102 | #1:2
    positions [["P1",3],["P2",-3]] last trade 102
    |}]

let%expect_test "H5. a halt gives nobody a right that he does not have: in the last part of an auction there are still no cancels" =
  Story.engine
    [ auction 100 5; buy 1 102 5; phase To_auction_no_cancel; Halt; cancel 1; cancel_all "P1"; Resume; cancel 1 ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 5@102
       Accepted #1
       | ---------
       | BID 102 | #1:5
    e3. phase AuctionNoCancel
       Phase -> AuctionNoCancel
       | ---------
       | BID 102 | #1:5
    e4. halt
       Halted since e4
       | ---------
       | BID 102 | #1:5
    e5. cancel #1
       Rejected #1 (wrong phase)
       | ---------
       | BID 102 | #1:5
    e6. cancel all orders of P1
       Cancel all: rejected (wrong phase)
       | ---------
       | BID 102 | #1:5
    e7. resume
       Resumed, it was halted since e4
       | ---------
       | BID 102 | #1:5
    e8. cancel #1
       Rejected #1 (wrong phase)
       | ---------
       | BID 102 | #1:5
    positions [] last trade -
    |}]

let%expect_test "H6. a random close that is due waits for the end of the halt, and the first event after it comes too late for the auction" =
  Story.engine
    [
      auction 100 5; buy 1 102 5; sell 2 98 3; phase To_auction_no_cancel; Halt; closes_next; sell 3 100 1;
      config (); Resume; sell 4 100 1;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 5@102
       Accepted #1
       | ---------
       | BID 102 | #1:5
    e3. sell #2 3@98
       Accepted #2
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e4. phase AuctionNoCancel
       Phase -> AuctionNoCancel
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e5. halt
       Halted since e5
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e6. phase AuctionRandomClose seed=1 window=1
       Phase -> AuctionRandomClose
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e7. sell #3 1@100
       Rejected #3 (market halted)
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e8. config {}
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e9. resume
       Resumed, it was halted since e5
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e10. sell #4 1@100
       Uncrossed at 102, volume 3
       Fill (auction) sell #2 / buy #1 3@102
       Phase -> Closed
       Rejected #4 (wrong phase)
       | ---------
       | BID 102 | #1:2
    positions [["P1",3],["P2",-3]] last trade 102
    |}]

let%expect_test "H7. a halt that comes at the moment of the random close comes before it" =
  Story.engine
    [ auction 100 5; buy 1 102 5; sell 2 98 3; phase To_auction_no_cancel; closes_next; Halt; Resume; Halt ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 5@102
       Accepted #1
       | ---------
       | BID 102 | #1:5
    e3. sell #2 3@98
       Accepted #2
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e4. phase AuctionNoCancel
       Phase -> AuctionNoCancel
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e5. phase AuctionRandomClose seed=1 window=1
       Phase -> AuctionRandomClose
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e6. halt
       Halted since e6
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e7. resume
       Resumed, it was halted since e6
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e8. halt
       Halted since e8
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    positions [] last trade -
    |}]

let%expect_test "H8. to give up an auction without a trade: halt, cancel all orders, close" =
  Story.engine
    [
      auction 100 5; buy 1 102 5; sell 2 98 3; market_buy ~by:"P3" 3 2; phase To_auction_no_cancel; Halt;
      operator_cancels_everybody; phase To_closed; Resume; phase To_pre_open;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. buy #1 5@102
       Accepted #1
       | ---------
       | BID 102 | #1:5
    e3. sell #2 3@98
       Accepted #2
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e4. market buy #3 2 [P3]
       Accepted #3
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e5. phase AuctionNoCancel
       Phase -> AuctionNoCancel
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e6. halt
       Halted since e6
       | ASK  98 | #2:3
       | ---------
       | BID 102 | #1:5
    e7. operator cancels all orders of everybody
       Cancelled #1 (5 left)
       Cancelled #2 (3 left)
       Cancelled #3 (2 left)
       All cancelled: 3
       | (empty book)
    e8. phase Closed
       Uncrossed: nothing can trade
       Phase -> Closed
       | (empty book)
    e9. resume
       Resumed, it was halted since e6
       | (empty book)
    e10. phase PreOpen
       Phase -> PreOpen
       | (empty book)
    positions [] last trade -
    |}]

let%expect_test "C1. all of one participant: on both sides, best price first and then by age, and nobody else's" =
  Story.engine
    [
      buy 1 98 1; buy 2 99 2; buy ~by:"P3" 3 99 3; buy 4 99 4; sell ~by:"P1" 5 102 5; sell ~by:"P1" 6 101 6;
      sell 7 101 7; cancel_all "P1";
    ];
  [%expect {|
    e1. buy #1 1@98
       Accepted #1
       | --------
       | BID 98 | #1:1
    e2. buy #2 2@99
       Accepted #2
       | --------
       | BID 99 | #2:2
       | BID 98 | #1:1
    e3. buy #3 3@99 [P3]
       Accepted #3
       | --------
       | BID 99 | #2:2 #3:3
       | BID 98 | #1:1
    e4. buy #4 4@99
       Accepted #4
       | --------
       | BID 99 | #2:2 #3:3 #4:4
       | BID 98 | #1:1
    e5. sell #5 5@102 [P1]
       Accepted #5
       | ASK 102 | #5:5
       | ---------
       | BID  99 | #2:2 #3:3 #4:4
       | BID  98 | #1:1
    e6. sell #6 6@101 [P1]
       Accepted #6
       | ASK 102 | #5:5
       | ASK 101 | #6:6
       | ---------
       | BID  99 | #2:2 #3:3 #4:4
       | BID  98 | #1:1
    e7. sell #7 7@101
       Accepted #7
       | ASK 102 | #5:5
       | ASK 101 | #6:6 #7:7
       | ---------
       | BID  99 | #2:2 #3:3 #4:4
       | BID  98 | #1:1
    e8. cancel all orders of P1
       Cancelled #2 (2 left)
       Cancelled #4 (4 left)
       Cancelled #1 (1 left)
       Cancelled #6 (6 left)
       Cancelled #5 (5 left)
       All cancelled: 5
       | ASK 101 | #7:7
       | ---------
       | BID  99 | #3:3
    positions [] last trade -
    |}]

let%expect_test "C2. of an order that is partly filled the rest is cancelled; its trades, the positions and the last price stay" =
  Story.engine [ buy 1 100 10; sell 2 100 4; operator_cancels "P1"; sell 3 100 4; buy 1 100 1 ];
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
    e3. operator cancels all orders of P1
       Cancelled #1 (6 left)
       All cancelled: 1
       | (empty book)
    e4. sell #3 4@100
       Accepted #3
       | ASK 100 | #3:4
       | ---------
    e5. buy #1 1@100
       Rejected #1 (duplicate orderId)
       | ASK 100 | #3:4
       | ---------
    positions [["P1",4],["P2",-4]] last trade 100
    |}]

let%expect_test "C3. who has no open orders hears that it were none, and so does everybody the second time" =
  Story.engine
    [ cancel_all "P1"; buy 1 100 1; operator_cancels "P9"; operator_cancels_everybody; operator_cancels_everybody ];
  [%expect {|
    e1. cancel all orders of P1
       All cancelled: 0
       | (empty book)
    e2. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    e3. operator cancels all orders of P9
       All cancelled: 0
       | ---------
       | BID 100 | #1:1
    e4. operator cancels all orders of everybody
       Cancelled #1 (1 left)
       All cancelled: 1
       | (empty book)
    e5. operator cancels all orders of everybody
       All cancelled: 0
       | (empty book)
    positions [] last trade -
    |}]

let%expect_test "C4. in the input part of an auction it is also about the orders without a price that wait for the uncross" =
  Story.engine
    [
      auction 100 5; market_buy 1 5; market_buy ~by:"P3" 2 6; buy 3 101 7; sell 4 99 8; cancel_all "P1";
      phase To_closed;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. market buy #1 5
       Accepted #1
       | (empty book)
    e3. market buy #2 6 [P3]
       Accepted #2
       | (empty book)
    e4. buy #3 7@101
       Accepted #3
       | ---------
       | BID 101 | #3:7
    e5. sell #4 8@99
       Accepted #4
       | ASK  99 | #4:8
       | ---------
       | BID 101 | #3:7
    e6. cancel all orders of P1
       Cancelled #3 (7 left)
       Cancelled #1 (5 left)
       All cancelled: 2
       | ASK 99 | #4:8
       | --------
    e7. phase Closed
       Uncrossed at 99, volume 6
       Fill (auction) sell #4 / buy #2 6@99
       Phase -> Closed
       | ASK 99 | #4:2
       | --------
    positions [["P2",-6],["P3",6]] last trade 99
    |}]

let%expect_test "C5. after it a participant can cancel nothing any more, not even all at once; the operator can" =
  Story.engine
    [
      auction 100 5; market_buy 1 5; buy 2 101 7; sell 3 99 8; phase To_auction_no_cancel; cancel_all "P1";
      operator_cancels "P1"; closes_next; operator_cancels_everybody;
    ];
  [%expect {|
    e1. phase AuctionInput ref=100 band=5%
       Phase -> AuctionInput
       | (empty book)
    e2. market buy #1 5
       Accepted #1
       | (empty book)
    e3. buy #2 7@101
       Accepted #2
       | ---------
       | BID 101 | #2:7
    e4. sell #3 8@99
       Accepted #3
       | ASK  99 | #3:8
       | ---------
       | BID 101 | #2:7
    e5. phase AuctionNoCancel
       Phase -> AuctionNoCancel
       | ASK  99 | #3:8
       | ---------
       | BID 101 | #2:7
    e6. cancel all orders of P1
       Cancel all: rejected (wrong phase)
       | ASK  99 | #3:8
       | ---------
       | BID 101 | #2:7
    e7. operator cancels all orders of P1
       Cancelled #2 (7 left)
       Cancelled #1 (5 left)
       All cancelled: 2
       | ASK 99 | #3:8
       | --------
    e8. phase AuctionRandomClose seed=1 window=1
       Phase -> AuctionRandomClose
       | ASK 99 | #3:8
       | --------
    e9. operator cancels all orders of everybody
       Uncrossed: nothing can trade
       Phase -> Closed
       Cancelled #3 (8 left)
       All cancelled: 1
       | (empty book)
    positions [] last trade -
    |}]

let%expect_test "C6. it works in every phase, and nothing has to be halted for it" =
  Story.engine
    [
      buy 1 99 1; sell 2 101 1; phase To_closed; cancel_all "P1"; phase To_pre_open; operator_cancels "P2";
      phase To_continuous; buy 3 99 1; sell 4 101 1; operator_cancels_everybody; buy 5 99 1;
    ];
  [%expect {|
    e1. buy #1 1@99
       Accepted #1
       | --------
       | BID 99 | #1:1
    e2. sell #2 1@101
       Accepted #2
       | ASK 101 | #2:1
       | ---------
       | BID  99 | #1:1
    e3. phase Closed
       Phase -> Closed
       | ASK 101 | #2:1
       | ---------
       | BID  99 | #1:1
    e4. cancel all orders of P1
       Cancelled #1 (1 left)
       All cancelled: 1
       | ASK 101 | #2:1
       | ---------
    e5. phase PreOpen
       Phase -> PreOpen
       | ASK 101 | #2:1
       | ---------
    e6. operator cancels all orders of P2
       Cancelled #2 (1 left)
       All cancelled: 1
       | (empty book)
    e7. phase Continuous
       Phase -> Continuous
       | (empty book)
    e8. buy #3 1@99
       Accepted #3
       | --------
       | BID 99 | #3:1
    e9. sell #4 1@101
       Accepted #4
       | ASK 101 | #4:1
       | ---------
       | BID  99 | #3:1
    e10. operator cancels all orders of everybody
       Cancelled #3 (1 left)
       Cancelled #4 (1 left)
       All cancelled: 2
       | (empty book)
    e11. buy #5 1@99
       Accepted #5
       | --------
       | BID 99 | #5:1
    positions [] last trade -
    |}]
