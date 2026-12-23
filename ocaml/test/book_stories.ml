(* Order types and matching: the stories of test/stories/book.stories.test.ts. *)

open Build

let%expect_test "S1. IOC sweeps two levels, then the rest is cancelled" =
  Story.book [ sell 1 100 2; sell 2 101 3; sell 3 103 1; ioc_buy 4 101 9 ];
  [%expect {|
    1. sell #1 2@100
       Accepted #1
       | ASK 100 | #1:2
       | ---------
    2. sell #2 3@101
       Accepted #2
       | ASK 101 | #2:3
       | ASK 100 | #1:2
       | ---------
    3. sell #3 1@103
       Accepted #3
       | ASK 103 | #3:1
       | ASK 101 | #2:3
       | ASK 100 | #1:2
       | ---------
    4. ioc buy #4 9@101
       Accepted #4
       Fill #1 <- #4 2@100
       Fill #2 <- #4 3@101
       Cancelled #4 (4 left)
       | ASK 103 | #3:1
       | ---------
    |}]

let%expect_test "S2. cancel after a partial fill returns only what was left" =
  Story.book [ buy 1 100 10; sell 2 100 4; cancel 1 ];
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
    |}]

let%expect_test "S3. the id of a fully filled order can't be used again" =
  Story.book [ sell 1 100 2; buy 2 100 2; sell 1 100 5; buy 2 99 1 ];
  [%expect {|
    1. sell #1 2@100
       Accepted #1
       | ASK 100 | #1:2
       | ---------
    2. buy #2 2@100
       Accepted #2
       Fill #1 <- #2 2@100
       | (empty book)
    3. sell #1 5@100
       Rejected #1 (duplicate orderId)
       | (empty book)
    4. buy #2 1@99
       Rejected #2 (duplicate orderId)
       | (empty book)
    |}]

let%expect_test "S4. market buy when the ask side is empty" =
  Story.book [ buy 1 99 3; market_buy 2 5 ];
  [%expect {|
    1. buy #1 3@99
       Accepted #1
       | --------
       | BID 99 | #1:3
    2. market buy #2 5
       Accepted #2
       Cancelled #2 (5 left)
       | --------
       | BID 99 | #1:3
    |}]

let%expect_test "S5. market sell when the bid side is empty" =
  Story.book [ sell 1 101 3; market_sell 2 2 ];
  [%expect {|
    1. sell #1 3@101
       Accepted #1
       | ASK 101 | #1:3
       | ---------
    2. market sell #2 2
       Accepted #2
       Cancelled #2 (2 left)
       | ASK 101 | #1:3
       | ---------
    |}]

let%expect_test "S6. a maker keeps its queue place after a partial fill; a later order queues behind it" =
  Story.book [ sell 1 100 5; buy 2 100 2; sell 3 100 1; buy 4 100 4 ];
  [%expect {|
    1. sell #1 5@100
       Accepted #1
       | ASK 100 | #1:5
       | ---------
    2. buy #2 2@100
       Accepted #2
       Fill #1 <- #2 2@100
       | ASK 100 | #1:3
       | ---------
    3. sell #3 1@100
       Accepted #3
       | ASK 100 | #1:3 #3:1
       | ---------
    4. buy #4 4@100
       Accepted #4
       Fill #1 <- #4 3@100
       Fill #3 <- #4 1@100
       | (empty book)
    |}]

let%expect_test "S7. a limit sell crosses two bid levels and the rest rests" =
  Story.book [ buy 1 102 1; buy 2 101 1; buy 3 99 1; sell 4 100 5 ];
  [%expect {|
    1. buy #1 1@102
       Accepted #1
       | ---------
       | BID 102 | #1:1
    2. buy #2 1@101
       Accepted #2
       | ---------
       | BID 102 | #1:1
       | BID 101 | #2:1
    3. buy #3 1@99
       Accepted #3
       | ---------
       | BID 102 | #1:1
       | BID 101 | #2:1
       | BID  99 | #3:1
    4. sell #4 5@100
       Accepted #4
       Fill #1 <- #4 1@102
       Fill #2 <- #4 1@101
       | ASK 100 | #4:3
       | ---------
       | BID  99 | #3:1
    |}]

let%expect_test "S8. wiping out the best level makes the next level best" =
  Story.book [ sell 1 100 2; sell 2 102 2; buy 3 100 2; buy 4 102 1 ];
  [%expect {|
    1. sell #1 2@100
       Accepted #1
       | ASK 100 | #1:2
       | ---------
    2. sell #2 2@102
       Accepted #2
       | ASK 102 | #2:2
       | ASK 100 | #1:2
       | ---------
    3. buy #3 2@100
       Accepted #3
       Fill #1 <- #3 2@100
       | ASK 102 | #2:2
       | ---------
    4. buy #4 1@102
       Accepted #4
       Fill #2 <- #4 1@102
       | ASK 102 | #2:1
       | ---------
    |}]

let%expect_test "S9. cancelling the only order of the best level" =
  Story.book [ buy 1 100 1; buy 2 98 1; cancel 1; sell 3 98 1 ];
  [%expect {|
    1. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    2. buy #2 1@98
       Accepted #2
       | ---------
       | BID 100 | #1:1
       | BID  98 | #2:1
    3. cancel #1
       Cancelled #1 (1 left)
       | --------
       | BID 98 | #2:1
    4. sell #3 1@98
       Accepted #3
       Fill #2 <- #3 1@98
       | (empty book)
    |}]

let%expect_test "S10. cancelling the head of a level: the next order fills first" =
  Story.book [ buy 1 100 1; buy 2 100 2; cancel 1; sell 3 100 1 ];
  [%expect {|
    1. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    2. buy #2 2@100
       Accepted #2
       | ---------
       | BID 100 | #1:1 #2:2
    3. cancel #1
       Cancelled #1 (1 left)
       | ---------
       | BID 100 | #2:2
    4. sell #3 1@100
       Accepted #3
       Fill #2 <- #3 1@100
       | ---------
       | BID 100 | #2:1
    |}]

let%expect_test "S11. cancelling the tail of a level" =
  Story.book [ sell 1 100 1; sell 2 100 2; cancel 2; buy 3 100 2 ];
  [%expect {|
    1. sell #1 1@100
       Accepted #1
       | ASK 100 | #1:1
       | ---------
    2. sell #2 2@100
       Accepted #2
       | ASK 100 | #1:1 #2:2
       | ---------
    3. cancel #2
       Cancelled #2 (2 left)
       | ASK 100 | #1:1
       | ---------
    4. buy #3 2@100
       Accepted #3
       Fill #1 <- #3 1@100
       | ---------
       | BID 100 | #3:1
    |}]

let%expect_test "S12. price boundary: a buy exactly at the best ask crosses, one tick lower does not" =
  Story.book [ sell 1 100 2; buy 2 99 1; buy 3 100 1 ];
  [%expect {|
    1. sell #1 2@100
       Accepted #1
       | ASK 100 | #1:2
       | ---------
    2. buy #2 1@99
       Accepted #2
       | ASK 100 | #1:2
       | ---------
       | BID  99 | #2:1
    3. buy #3 1@100
       Accepted #3
       Fill #1 <- #3 1@100
       | ASK 100 | #1:1
       | ---------
       | BID  99 | #2:1
    |}]

let%expect_test "S13. price boundary: a sell exactly at the best bid crosses, one tick higher does not" =
  Story.book [ buy 1 100 2; sell 2 101 1; sell 3 100 1 ];
  [%expect {|
    1. buy #1 2@100
       Accepted #1
       | ---------
       | BID 100 | #1:2
    2. sell #2 1@101
       Accepted #2
       | ASK 101 | #2:1
       | ---------
       | BID 100 | #1:2
    3. sell #3 1@100
       Accepted #3
       Fill #1 <- #3 1@100
       | ASK 101 | #2:1
       | ---------
       | BID 100 | #1:1
    |}]

let%expect_test "S14. FIFO does not care who sent the order" =
  Story.book
    [
      buy 1 100 1 ~by:"alice"; buy 2 100 1 ~by:"bob"; buy 3 100 1 ~by:"alice"; sell 4 100 2 ~by:"carol";
    ];
  [%expect {|
    1. buy #1 1@100 [alice]
       Accepted #1
       | ---------
       | BID 100 | #1:1
    2. buy #2 1@100 [bob]
       Accepted #2
       | ---------
       | BID 100 | #1:1 #2:1
    3. buy #3 1@100 [alice]
       Accepted #3
       | ---------
       | BID 100 | #1:1 #2:1 #3:1
    4. sell #4 2@100 [carol]
       Accepted #4
       Fill #1 <- #4 1@100
       Fill #2 <- #4 1@100
       | ---------
       | BID 100 | #3:1
    |}]

let%expect_test "S15. a taker cancels its own resting remainder after a sweep" =
  Story.book [ sell 1 100 1; sell 2 101 1; buy 3 101 5; cancel 3 ];
  [%expect {|
    1. sell #1 1@100
       Accepted #1
       | ASK 100 | #1:1
       | ---------
    2. sell #2 1@101
       Accepted #2
       | ASK 101 | #2:1
       | ASK 100 | #1:1
       | ---------
    3. buy #3 5@101
       Accepted #3
       Fill #1 <- #3 1@100
       Fill #2 <- #3 1@101
       | ---------
       | BID 101 | #3:3
    4. cancel #3
       Cancelled #3 (3 left)
       | (empty book)
    |}]

let%expect_test "S16. IOC with nothing on the other side" =
  Story.book [ sell 1 105 1; ioc_sell 2 100 3 ];
  [%expect {|
    1. sell #1 1@105
       Accepted #1
       | ASK 105 | #1:1
       | ---------
    2. ioc sell #2 3@100
       Accepted #2
       Cancelled #2 (3 left)
       | ASK 105 | #1:1
       | ---------
    |}]

let%expect_test "S17. market order bigger than three levels" =
  Story.book [ buy 1 100 1; buy 2 99 2; buy 3 98 3; market_sell 4 10 ];
  [%expect {|
    1. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    2. buy #2 2@99
       Accepted #2
       | ---------
       | BID 100 | #1:1
       | BID  99 | #2:2
    3. buy #3 3@98
       Accepted #3
       | ---------
       | BID 100 | #1:1
       | BID  99 | #2:2
       | BID  98 | #3:3
    4. market sell #4 10
       Accepted #4
       Fill #1 <- #4 1@100
       Fill #2 <- #4 2@99
       Fill #3 <- #4 3@98
       Cancelled #4 (4 left)
       | (empty book)
    |}]

let%expect_test "S18. the id of a market order is burned too" =
  Story.book [ market_buy 1 1; buy 1 100 1; cancel 1 ];
  [%expect {|
    1. market buy #1 1
       Accepted #1
       Cancelled #1 (1 left)
       | (empty book)
    2. buy #1 1@100
       Rejected #1 (duplicate orderId)
       | (empty book)
    3. cancel #1
       Rejected #1 (unknown orderId)
       | (empty book)
    |}]

let%expect_test "S19. cancel of an unknown id leaves the book untouched" =
  Story.book [ buy 1 100 1; sell 2 103 1; cancel 77 ];
  [%expect {|
    1. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    2. sell #2 1@103
       Accepted #2
       | ASK 103 | #2:1
       | ---------
       | BID 100 | #1:1
    3. cancel #77
       Rejected #77 (unknown orderId)
       | ASK 103 | #2:1
       | ---------
       | BID 100 | #1:1
    |}]

let%expect_test "S20. a deep cross trades at each maker's price (price improvement for the taker)" =
  Story.book [ sell 1 98 1; sell 2 99 1; buy 3 105 2 ];
  [%expect {|
    1. sell #1 1@98
       Accepted #1
       | ASK 98 | #1:1
       | --------
    2. sell #2 1@99
       Accepted #2
       | ASK 99 | #2:1
       | ASK 98 | #1:1
       | --------
    3. buy #3 2@105
       Accepted #3
       Fill #1 <- #3 1@98
       Fill #2 <- #3 1@99
       | (empty book)
    |}]

let%expect_test "S21. the same participant on both sides: by default the resting order is cancelled, no trade (D30)" =
  Story.book [ sell 1 100 2 ~by:"alice"; buy 2 100 1 ~by:"alice" ];
  [%expect {|
    1. sell #1 2@100 [alice]
       Accepted #1
       | ASK 100 | #1:2
       | ---------
    2. buy #2 1@100 [alice]
       Accepted #2
       Cancelled #1 (2 left) [self-match]
       | ---------
       | BID 100 | #2:1
    |}]

let%expect_test "S22. a cancelled order's id stays burned" =
  Story.book [ buy 1 100 1; cancel 1; buy 1 100 1; cancel 1 ];
  [%expect {|
    1. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    2. cancel #1
       Cancelled #1 (1 left)
       | (empty book)
    3. buy #1 1@100
       Rejected #1 (duplicate orderId)
       | (empty book)
    4. cancel #1
       Rejected #1 (unknown orderId)
       | (empty book)
    |}]
