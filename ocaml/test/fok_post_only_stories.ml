(* Fill-or-kill and post-only: the stories of test/stories/fokPostOnly.stories.test.ts. *)

open Build

let%expect_test "K1. FOK with enough at its price fills completely across two levels" =
  Story.book [ sell 1 100 2; sell 2 101 3; sell 3 102 9; fok_buy 4 101 5 ];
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
    3. sell #3 9@102
       Accepted #3
       | ASK 102 | #3:9
       | ASK 101 | #2:3
       | ASK 100 | #1:2
       | ---------
    4. fok buy #4 5@101
       Accepted #4
       Fill #1 <- #4 2@100
       Fill #2 <- #4 3@101
       | ASK 102 | #3:9
       | ---------
    |}]

let%expect_test "K2. FOK that can't fill completely does nothing: Accepted, Cancelled with full qty, book unchanged" =
  Story.book [ sell 1 100 2; sell 2 101 3; fok_buy 3 101 6 ];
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
    3. fok buy #3 6@101
       Accepted #3
       Cancelled #3 (6 left)
       | ASK 101 | #2:3
       | ASK 100 | #1:2
       | ---------
    |}]

let%expect_test "K3. FOK counts only levels inside its limit" =
  Story.book [ buy 1 100 1; buy 2 98 10; fok_sell 3 99 2 ];
  [%expect {|
    1. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    2. buy #2 10@98
       Accepted #2
       | ---------
       | BID 100 | #1:1
       | BID  98 | #2:10
    3. fok sell #3 2@99
       Accepted #3
       Cancelled #3 (2 left)
       | ---------
       | BID 100 | #1:1
       | BID  98 | #2:10
    |}]

let%expect_test "K4. FOK on an empty book is killed, and its id is burned" =
  Story.book [ fok_sell 1 100 1; buy 1 100 1 ];
  [%expect {|
    1. fok sell #1 1@100
       Accepted #1
       Cancelled #1 (1 left)
       | (empty book)
    2. buy #1 1@100
       Rejected #1 (duplicate orderId)
       | (empty book)
    |}]

let%expect_test "K5. FOK for exactly what is there leaves an empty side" =
  Story.book [ buy 1 100 2; buy 2 100 3; fok_sell 3 100 5 ];
  [%expect {|
    1. buy #1 2@100
       Accepted #1
       | ---------
       | BID 100 | #1:2
    2. buy #2 3@100
       Accepted #2
       | ---------
       | BID 100 | #1:2 #2:3
    3. fok sell #3 5@100
       Accepted #3
       Fill #1 <- #3 2@100
       Fill #2 <- #3 3@100
       | (empty book)
    |}]

let%expect_test "O1. post-only that does not cross rests like a limit order" =
  Story.book [ sell 1 101 1; post_buy 2 100 3; sell 3 100 1 ];
  [%expect {|
    1. sell #1 1@101
       Accepted #1
       | ASK 101 | #1:1
       | ---------
    2. post-only buy #2 3@100
       Accepted #2
       | ASK 101 | #1:1
       | ---------
       | BID 100 | #2:3
    3. sell #3 1@100
       Accepted #3
       Fill #2 <- #3 1@100
       | ASK 101 | #1:1
       | ---------
       | BID 100 | #2:2
    |}]

let%expect_test "O2. post-only that would cross is rejected and the book is unchanged" =
  Story.book [ sell 1 101 1; post_buy 2 101 3; post_buy 3 105 1 ];
  [%expect {|
    1. sell #1 1@101
       Accepted #1
       | ASK 101 | #1:1
       | ---------
    2. post-only buy #2 3@101
       Rejected #2 (post-only would cross)
       | ASK 101 | #1:1
       | ---------
    3. post-only buy #3 1@105
       Rejected #3 (post-only would cross)
       | ASK 101 | #1:1
       | ---------
    |}]

let%expect_test "O3. a rejected post-only does not burn its id" =
  Story.book [ buy 1 100 1; post_sell 2 100 1; post_sell 2 101 1; cancel 2 ];
  [%expect {|
    1. buy #1 1@100
       Accepted #1
       | ---------
       | BID 100 | #1:1
    2. post-only sell #2 1@100
       Rejected #2 (post-only would cross)
       | ---------
       | BID 100 | #1:1
    3. post-only sell #2 1@101
       Accepted #2
       | ASK 101 | #2:1
       | ---------
       | BID 100 | #1:1
    4. cancel #2
       Cancelled #2 (1 left)
       | ---------
       | BID 100 | #1:1
    |}]

let%expect_test "O4. post-only on an empty opposite side always rests" =
  Story.book [ post_sell 1 1 4; buy 2 1 1 ];
  [%expect {|
    1. post-only sell #1 4@1
       Accepted #1
       | ASK 1 | #1:4
       | -------
    2. buy #2 1@1
       Accepted #2
       Fill #1 <- #2 1@1
       | ASK 1 | #1:3
       | -------
    |}]
