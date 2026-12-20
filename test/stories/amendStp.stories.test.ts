// Stories: amend with priority rules, and self-match prevention (STP), on both books.

import { describe, expect, it } from "vitest";
import { LEGACY_PARTICIPANT } from "../../src/domain/types.js";
import { amend, BOOKS, buy, cancel, fokBuy, iocBuy, marketBuy, postBuy, sell, withStp } from "../support/builders.js";
import { story } from "../support/story.js";

describe.each(BOOKS)("%s book - amend stories", (_name, makeBook) => {
  it("A1. qty decrease at the same price keeps the queue place", () => {
    expect(story(makeBook(), [buy(1, 100, 5), buy(2, 100, 5), amend(1, { qty: 2 }), sell(3, 100, 3)])).toMatchInlineSnapshot(`
      "1. buy #1 5@100
         Accepted #1
         | ---------
         | BID 100 | #1:5
      2. buy #2 5@100
         Accepted #2
         | ---------
         | BID 100 | #1:5 #2:5
      3. amend #1 qty=2
         Amended #1 -> 2@100
         | ---------
         | BID 100 | #1:2 #2:5
      4. sell #3 3@100
         Accepted #3
         Fill #1 <- #3 2@100
         Fill #2 <- #3 1@100
         | ---------
         | BID 100 | #2:4"
    `);
  });

  it("A2. qty increase loses priority: the order moves to the tail of its level", () => {
    expect(story(makeBook(), [buy(1, 100, 2), buy(2, 100, 2), amend(1, { qty: 4 }), sell(3, 100, 3)])).toMatchInlineSnapshot(`
      "1. buy #1 2@100
         Accepted #1
         | ---------
         | BID 100 | #1:2
      2. buy #2 2@100
         Accepted #2
         | ---------
         | BID 100 | #1:2 #2:2
      3. amend #1 qty=4
         Amended #1 -> 4@100
         | ---------
         | BID 100 | #2:2 #1:4
      4. sell #3 3@100
         Accepted #3
         Fill #2 <- #3 2@100
         Fill #1 <- #3 1@100
         | ---------
         | BID 100 | #1:3"
    `);
  });

  it("A3. a price change moves the order to the tail of the new level", () => {
    expect(story(makeBook(), [buy(1, 99, 1), buy(2, 100, 1), buy(3, 99, 2), amend(1, { price: 100 }), sell(4, 100, 2)])).toMatchInlineSnapshot(`
      "1. buy #1 1@99
         Accepted #1
         | --------
         | BID 99 | #1:1
      2. buy #2 1@100
         Accepted #2
         | ---------
         | BID 100 | #2:1
         | BID  99 | #1:1
      3. buy #3 2@99
         Accepted #3
         | ---------
         | BID 100 | #2:1
         | BID  99 | #1:1 #3:2
      4. amend #1 price=100
         Amended #1 -> 1@100
         | ---------
         | BID 100 | #2:1 #1:1
         | BID  99 | #3:2
      5. sell #4 2@100
         Accepted #4
         Fill #2 <- #4 1@100
         Fill #1 <- #4 1@100
         | --------
         | BID 99 | #3:2"
    `);
  });

  it("A4. an amend that crosses trades first as a taker, then rests the rest at the new price", () => {
    expect(story(makeBook(), [sell(1, 101, 2), sell(2, 102, 2), buy(3, 99, 5), amend(3, { price: 101 })])).toMatchInlineSnapshot(`
      "1. sell #1 2@101
         Accepted #1
         | ASK 101 | #1:2
         | ---------
      2. sell #2 2@102
         Accepted #2
         | ASK 102 | #2:2
         | ASK 101 | #1:2
         | ---------
      3. buy #3 5@99
         Accepted #3
         | ASK 102 | #2:2
         | ASK 101 | #1:2
         | ---------
         | BID  99 | #3:5
      4. amend #3 price=101
         Amended #3 -> 5@101
         Fill #1 <- #3 2@101
         | ASK 102 | #2:2
         | ---------
         | BID 101 | #3:3"
    `);
  });

  it("A5. an amend that crosses and fills completely leaves nothing resting", () => {
    expect(story(makeBook(), [sell(1, 101, 5), buy(2, 99, 2), amend(2, { price: 103, qty: 3 })])).toMatchInlineSnapshot(`
      "1. sell #1 5@101
         Accepted #1
         | ASK 101 | #1:5
         | ---------
      2. buy #2 2@99
         Accepted #2
         | ASK 101 | #1:5
         | ---------
         | BID  99 | #2:2
      3. amend #2 price=103 qty=3
         Amended #2 -> 3@103
         Fill #1 <- #2 3@101
         | ASK 101 | #1:2
         | ---------"
    `);
  });

  it("A6. amend of an unknown, filled or cancelled id is rejected", () => {
    expect(story(makeBook(), [sell(1, 100, 1), buy(2, 100, 1), buy(3, 99, 1), cancel(3), amend(1, { qty: 1 }), amend(3, { qty: 1 }), amend(9, { price: 5 })])).toMatchInlineSnapshot(`
      "1. sell #1 1@100
         Accepted #1
         | ASK 100 | #1:1
         | ---------
      2. buy #2 1@100
         Accepted #2
         Fill #1 <- #2 1@100
         | (empty book)
      3. buy #3 1@99
         Accepted #3
         | --------
         | BID 99 | #3:1
      4. cancel #3
         Cancelled #3 (1 left)
         | (empty book)
      5. amend #1 qty=1
         Rejected #1 (unknown orderId)
         | (empty book)
      6. amend #3 qty=1
         Rejected #3 (unknown orderId)
         | (empty book)
      7. amend #9 price=5
         Rejected #9 (unknown orderId)
         | (empty book)"
    `);
  });

  it("A7. newQty is the new REMAINING qty, also after a partial fill", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 4), amend(1, { qty: 3 }), sell(3, 100, 5)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
         Accepted #1
         | ---------
         | BID 100 | #1:10
      2. sell #2 4@100
         Accepted #2
         Fill #1 <- #2 4@100
         | ---------
         | BID 100 | #1:6
      3. amend #1 qty=3
         Amended #1 -> 3@100
         | ---------
         | BID 100 | #1:3
      4. sell #3 5@100
         Accepted #3
         Fill #1 <- #3 3@100
         | ASK 100 | #3:2
         | ---------"
    `);
  });

  it("A8. a post-only order stays post-only: an amend that would cross is rejected, one that doesn't is fine", () => {
    expect(story(makeBook(), [sell(1, 102, 1), postBuy(2, 100, 2), amend(2, { price: 102 }), amend(2, { price: 101 })])).toMatchInlineSnapshot(`
      "1. sell #1 1@102
         Accepted #1
         | ASK 102 | #1:1
         | ---------
      2. post-only buy #2 2@100
         Accepted #2
         | ASK 102 | #1:1
         | ---------
         | BID 100 | #2:2
      3. amend #2 price=102
         Rejected #2 (post-only would cross)
         | ASK 102 | #1:1
         | ---------
         | BID 100 | #2:2
      4. amend #2 price=101
         Amended #2 -> 2@101
         | ASK 102 | #1:1
         | ---------
         | BID 101 | #2:2"
    `);
  });

  it("A9. an amend that changes nothing keeps the place", () => {
    expect(story(makeBook(), [sell(1, 100, 1), sell(2, 100, 1), amend(1, { price: 100, qty: 1 }), buy(3, 100, 1)])).toMatchInlineSnapshot(`
      "1. sell #1 1@100
         Accepted #1
         | ASK 100 | #1:1
         | ---------
      2. sell #2 1@100
         Accepted #2
         | ASK 100 | #1:1 #2:1
         | ---------
      3. amend #1 price=100 qty=1
         Amended #1 -> 1@100
         | ASK 100 | #1:1 #2:1
         | ---------
      4. buy #3 1@100
         Accepted #3
         Fill #1 <- #3 1@100
         | ASK 100 | #2:1
         | ---------"
    `);
  });
});

describe.each(BOOKS)("%s book - self-match prevention stories", (_name, makeBook) => {
  it("T1. CancelResting (default): the own resting order is cancelled and the taker keeps walking", () => {
    expect(story(makeBook(), [sell(1, 100, 2, "alice"), sell(2, 100, 2, "bob"), buy(3, 100, 3, "alice")])).toMatchInlineSnapshot(`
      "1. sell #1 2@100 [alice]
         Accepted #1
         | ASK 100 | #1:2
         | ---------
      2. sell #2 2@100 [bob]
         Accepted #2
         | ASK 100 | #1:2 #2:2
         | ---------
      3. buy #3 3@100 [alice]
         Accepted #3
         Cancelled #1 (2 left) [self-match]
         Fill #2 <- #3 2@100
         | ---------
         | BID 100 | #3:1"
    `);
  });

  it("T2. CancelAggressing: the taker's open qty is cancelled; earlier fills stand; the own order stays", () => {
    expect(story(makeBook(), [sell(1, 100, 1, "bob"), sell(2, 101, 5, "alice"), withStp(buy(3, 101, 4, "alice"), "CancelAggressing")])).toMatchInlineSnapshot(`
      "1. sell #1 1@100 [bob]
         Accepted #1
         | ASK 100 | #1:1
         | ---------
      2. sell #2 5@101 [alice]
         Accepted #2
         | ASK 101 | #2:5
         | ASK 100 | #1:1
         | ---------
      3. buy #3 4@101 [alice] stp=CancelAggressing
         Accepted #3
         Fill #1 <- #3 1@100
         Cancelled #3 (3 left) [self-match]
         | ASK 101 | #2:5
         | ---------"
    `);
  });

  it("T3. CancelBoth: both the own resting order and the taker are cancelled", () => {
    expect(story(makeBook(), [sell(1, 100, 5, "alice"), withStp(buy(2, 100, 3, "alice"), "CancelBoth")])).toMatchInlineSnapshot(`
      "1. sell #1 5@100 [alice]
         Accepted #1
         | ASK 100 | #1:5
         | ---------
      2. buy #2 3@100 [alice] stp=CancelBoth
         Accepted #2
         Cancelled #1 (5 left) [self-match]
         Cancelled #2 (3 left) [self-match]
         | (empty book)"
    `);
  });

  it("T4. DecrementAndCancel, resting order bigger: it is reduced (keeps its place), the taker is cancelled", () => {
    expect(story(makeBook(), [sell(1, 100, 5, "alice"), sell(2, 100, 1, "bob"), withStp(buy(3, 100, 2, "alice"), "DecrementAndCancel")])).toMatchInlineSnapshot(`
      "1. sell #1 5@100 [alice]
         Accepted #1
         | ASK 100 | #1:5
         | ---------
      2. sell #2 1@100 [bob]
         Accepted #2
         | ASK 100 | #1:5 #2:1
         | ---------
      3. buy #3 2@100 [alice] stp=DecrementAndCancel
         Accepted #3
         Reduced #1 by 2 (3 left) [self-match]
         Cancelled #3 (2 left) [self-match]
         | ASK 100 | #1:3 #2:1
         | ---------"
    `);
  });

  it("T5. DecrementAndCancel, taker bigger: the own order is cancelled, the taker is reduced and keeps walking", () => {
    expect(story(makeBook(), [sell(1, 100, 2, "alice"), sell(2, 101, 5, "bob"), withStp(buy(3, 101, 5, "alice"), "DecrementAndCancel")])).toMatchInlineSnapshot(`
      "1. sell #1 2@100 [alice]
         Accepted #1
         | ASK 100 | #1:2
         | ---------
      2. sell #2 5@101 [bob]
         Accepted #2
         | ASK 101 | #2:5
         | ASK 100 | #1:2
         | ---------
      3. buy #3 5@101 [alice] stp=DecrementAndCancel
         Accepted #3
         Cancelled #1 (2 left) [self-match]
         Reduced #3 by 2 (3 left) [self-match]
         Fill #2 <- #3 3@101
         | ASK 101 | #2:2
         | ---------"
    `);
  });

  it("T6. DecrementAndCancel, equal qty: both are cancelled", () => {
    expect(story(makeBook(), [sell(1, 100, 3, "alice"), withStp(iocBuy(2, 100, 3, "alice"), "DecrementAndCancel")])).toMatchInlineSnapshot(`
      "1. sell #1 3@100 [alice]
         Accepted #1
         | ASK 100 | #1:3
         | ---------
      2. ioc buy #2 3@100 [alice] stp=DecrementAndCancel
         Accepted #2
         Cancelled #1 (3 left) [self-match]
         Cancelled #2 (3 left) [self-match]
         | (empty book)"
    `);
  });

  it("T7. FOK with CancelResting: own orders don't count, but are cancelled when it fills", () => {
    expect(story(makeBook(), [sell(1, 100, 4, "alice"), sell(2, 101, 2, "bob"), fokBuy(3, 101, 3, "alice"), fokBuy(4, 101, 2, "alice")])).toMatchInlineSnapshot(`
      "1. sell #1 4@100 [alice]
         Accepted #1
         | ASK 100 | #1:4
         | ---------
      2. sell #2 2@101 [bob]
         Accepted #2
         | ASK 101 | #2:2
         | ASK 100 | #1:4
         | ---------
      3. fok buy #3 3@101 [alice]
         Accepted #3
         Cancelled #3 (3 left)
         | ASK 101 | #2:2
         | ASK 100 | #1:4
         | ---------
      4. fok buy #4 2@101 [alice]
         Accepted #4
         Cancelled #1 (4 left) [self-match]
         Fill #2 <- #4 2@101
         | (empty book)"
    `);
  });

  it("T8. FOK with CancelAggressing that would meet its own order first is killed and changes nothing", () => {
    expect(story(makeBook(), [sell(1, 100, 1, "alice"), sell(2, 101, 9, "bob"), withStp(fokBuy(3, 101, 2, "alice"), "CancelAggressing")])).toMatchInlineSnapshot(`
      "1. sell #1 1@100 [alice]
         Accepted #1
         | ASK 100 | #1:1
         | ---------
      2. sell #2 9@101 [bob]
         Accepted #2
         | ASK 101 | #2:9
         | ASK 100 | #1:1
         | ---------
      3. fok buy #3 2@101 [alice] stp=CancelAggressing
         Accepted #3
         Cancelled #3 (2 left)
         | ASK 101 | #2:9
         | ASK 100 | #1:1
         | ---------"
    `);
  });

  it("T9. orders of the legacy participant (v1 logs) never self-match", () => {
    expect(story(makeBook(), [sell(1, 100, 2, LEGACY_PARTICIPANT), buy(2, 100, 1, LEGACY_PARTICIPANT)])).toMatchInlineSnapshot(`
      "1. sell #1 2@100 [legacy]
         Accepted #1
         | ASK 100 | #1:2
         | ---------
      2. buy #2 1@100 [legacy]
         Accepted #2
         Fill #1 <- #2 1@100
         | ASK 100 | #1:1
         | ---------"
    `);
  });

  it("T10. a market order walks past its own orders by default", () => {
    expect(story(makeBook(), [sell(1, 100, 1, "bob"), sell(2, 101, 1, "alice"), sell(3, 102, 1, "bob"), marketBuy(4, 3, "alice")])).toMatchInlineSnapshot(`
      "1. sell #1 1@100 [bob]
         Accepted #1
         | ASK 100 | #1:1
         | ---------
      2. sell #2 1@101 [alice]
         Accepted #2
         | ASK 101 | #2:1
         | ASK 100 | #1:1
         | ---------
      3. sell #3 1@102 [bob]
         Accepted #3
         | ASK 102 | #3:1
         | ASK 101 | #2:1
         | ASK 100 | #1:1
         | ---------
      4. market buy #4 3 [alice]
         Accepted #4
         Fill #1 <- #4 1@100
         Cancelled #2 (1 left) [self-match]
         Fill #3 <- #4 1@102
         Cancelled #4 (1 left)
         | (empty book)"
    `);
  });

  it("T11. an amend that crosses into an own order cancels that order (default mode)", () => {
    expect(story(makeBook(), [sell(1, 101, 1, "alice"), sell(2, 101, 1, "bob"), buy(3, 99, 2, "alice"), amend(3, { price: 101 })])).toMatchInlineSnapshot(`
      "1. sell #1 1@101 [alice]
         Accepted #1
         | ASK 101 | #1:1
         | ---------
      2. sell #2 1@101 [bob]
         Accepted #2
         | ASK 101 | #1:1 #2:1
         | ---------
      3. buy #3 2@99 [alice]
         Accepted #3
         | ASK 101 | #1:1 #2:1
         | ---------
         | BID  99 | #3:2
      4. amend #3 price=101
         Amended #3 -> 2@101
         Cancelled #1 (1 left) [self-match]
         Fill #2 <- #3 1@101
         | ---------
         | BID 101 | #3:1"
    `);
  });

  it("T12. FOK with CancelAggressing whose own order sits behind others in the best level is killed, even if a worse level has enough", () => {
    expect(story(makeBook(), [sell(1, 100, 1, "bob"), sell(2, 100, 5, "alice"), sell(3, 101, 9, "bob"), withStp(fokBuy(4, 101, 3, "alice"), "CancelAggressing")])).toMatchInlineSnapshot(`
      "1. sell #1 1@100 [bob]
         Accepted #1
         | ASK 100 | #1:1
         | ---------
      2. sell #2 5@100 [alice]
         Accepted #2
         | ASK 100 | #1:1 #2:5
         | ---------
      3. sell #3 9@101 [bob]
         Accepted #3
         | ASK 101 | #3:9
         | ASK 100 | #1:1 #2:5
         | ---------
      4. fok buy #4 3@101 [alice] stp=CancelAggressing
         Accepted #4
         Cancelled #4 (3 left)
         | ASK 101 | #3:9
         | ASK 100 | #1:1 #2:5
         | ---------"
    `);
  });
});
