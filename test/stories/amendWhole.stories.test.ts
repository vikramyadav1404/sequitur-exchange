// Stories: an amend names the whole order, with what it has filled (D87). So it does not matter what the order has filled while the amend was on
// its way: it never trades more than its sender asks for. On both books.

import { describe, expect, it } from "vitest";
import { orderId, price, qty, type EngineCommand } from "../../src/domain/types.js";
import { amend, amendWhole, BOOKS, buy, cancel, must, postBuy, sell, withStp } from "../support/builders.js";
import { engineStory, story } from "../support/story.js";

describe.each(BOOKS)("%s book - amends that name the whole order", (_name, makeBook) => {
  it("W1. the fill comes first: of 8 lots in all, 5 are filled, so 3 are left", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 5), amendWhole(1, 8), sell(3, 100, 20)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | ---------"
    `);
  });

  it("W2. the amend comes first: in the end the same 8 lots are bought", () => {
    expect(story(makeBook(), [buy(1, 100, 10), amendWhole(1, 8), sell(2, 100, 5), sell(3, 100, 20)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | ---------"
    `);
  });

  it("W3. several fills, before the amend and after it, and then another amend", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 2), sell(3, 100, 3), amendWhole(1, 9), sell(4, 100, 1), amendWhole(1, 7), sell(5, 100, 20)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | ---------"
    `);
  });

  it("W4. a larger order: it loses its place, also if it has less left than when it was sent", () => {
    expect(story(makeBook(), [buy(1, 100, 10), buy(2, 100, 1), sell(3, 100, 6), amendWhole(1, 12), sell(4, 100, 3)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | BID 100 | #1:4"
    `);
  });

  it("W5. a smaller order keeps its place, also after a fill", () => {
    expect(story(makeBook(), [buy(1, 100, 10), buy(2, 100, 1), sell(3, 100, 6), amendWhole(1, 9), sell(4, 100, 3)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | BID 100 | #2:1"
    `);
  });

  it("W6. fewer lots than are filled already: a trade can't be taken back, but the rest is cancelled", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 6), amendWhole(1, 5), sell(3, 100, 1)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | ---------"
    `);
  });

  it("W7. exactly as many as are filled: the same, and a new price does not matter then", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 6), sell(3, 105, 9), amendWhole(1, 6, 105)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | ---------"
    `);
  });

  it("W8. an order that is filled stays finished, also if the amend asks for more", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 10), amendWhole(1, 15), amendWhole(1, 5), sell(3, 100, 1)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | ---------"
    `);
  });

  it("W9. an amend and a cancel cross: whichever comes first, nothing is left in the end", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 4), cancel(1), amendWhole(1, 12)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | (empty book)"
    `);
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 4), amendWhole(1, 12), cancel(1)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | (empty book)"
    `);
  });

  it("W10. the same amend twice: the second one changes nothing, whatever has been filled between them", () => {
    expect(story(makeBook(), [buy(1, 100, 10), buy(2, 100, 5), amendWhole(1, 8), sell(3, 100, 3), amendWhole(1, 8), sell(4, 100, 6)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | BID 100 | #2:4"
    `);
  });

  it("W11. a new price that crosses: it trades what is left of the whole and rests the remainder, and the next amend counts that trade, too", () => {
    expect(story(makeBook(), [buy(1, 99, 10), sell(2, 99, 4), sell(3, 101, 2), amendWhole(1, 9, 101), amendWhole(1, 8)])).toMatchInlineSnapshot(`
      "1. buy #1 10@99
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
         | BID 101 | #1:2"
    `);
  });

  it("W12. only a new price: the whole order stays as large as it was", () => {
    expect(story(makeBook(), [buy(1, 99, 10), sell(2, 99, 4), amend(1, { price: 100 }), amendWhole(1, 10), sell(3, 100, 20)])).toMatchInlineSnapshot(`
      "1. buy #1 10@99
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
         | ---------"
    `);
  });

  it("W13. lots that DecrementAndCancel takes away make the order itself smaller; they are not filled", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 2), withStp(sell(3, 100, 3, "P1"), "DecrementAndCancel"), amendWhole(1, 7), amendWhole(1, 6)])).toMatchInlineSnapshot(`
      "1. buy #1 10@100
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
         | BID 100 | #1:4"
    `);
  });

  it("W14. a post-only order stays post-only, but an amend that ends it is no trade", () => {
    expect(story(makeBook(), [postBuy(1, 99, 10), sell(2, 99, 4), sell(3, 101, 5), amendWhole(1, 9, 101), amendWhole(1, 4, 101)])).toMatchInlineSnapshot(`
      "1. post-only buy #1 10@99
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
         | ---------"
    `);
  });
});

describe("the engine, with its limits and phases", () => {
  const config = (limits: object): EngineCommand => ({ type: "ConfigSet", config: limits });
  const phase = (to: "PreOpen" | "Continuous" | "AuctionNoCancel" | "Closed"): EngineCommand => ({ type: "PhaseChange", to });
  const auction: EngineCommand = { type: "PhaseChange", to: "AuctionInput", referencePrice: must(price(100)), bandPercent: 5 };

  it("E1. the largest quantity of an order is about the whole order, so nobody gets beyond it in steps", () => {
    expect(engineStory([config({ maxOrderQty: 10 }), buy(1, 100, 10), sell(2, 100, 9), amendWhole(1, 11), amendWhole(1, 10)])).toMatchInlineSnapshot(`
      "e1. config {"maxOrderQty":10}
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
      positions [["P2",-9],["P1",9]] last trade 100"
    `);
  });

  it("E2. the position limit is about what is left", () => {
    expect(engineStory([config({ maxAbsPosition: 10 }), buy(1, 100, 10), sell(2, 100, 4), amendWhole(1, 11), amendWhole(1, 10)])).toMatchInlineSnapshot(`
      "e1. config {"maxAbsPosition":10}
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
      positions [["P2",-4],["P1",4]] last trade 100"
    `);
  });

  it("E3. if nothing would be left, no limit is asked: neither the quantity, nor the collar, nor the position", () => {
    expect(engineStory([buy(1, 100, 10), sell(2, 100, 6), config({ maxOrderQty: 1, maxAbsPosition: 1, collarTicks: 1 }), amendWhole(1, 7), amendWhole(1, 6, 150)])).toMatchInlineSnapshot(`
      "e1. buy #1 10@100
         Accepted #1
         | ---------
         | BID 100 | #1:10
      e2. sell #2 6@100
         Accepted #2
         Fill #1 <- #2 6@100
         | ---------
         | BID 100 | #1:4
      e3. config {"maxOrderQty":1,"maxAbsPosition":1,"collarTicks":1}
         | ---------
         | BID 100 | #1:4
      e4. amend #1 whole=7
         Rejected #1 (risk: order qty above limit)
         | ---------
         | BID 100 | #1:4
      e5. amend #1 price=150 whole=6
         Cancelled #1 (4 left) [by its amend]
         | (empty book)
      positions [["P2",-6],["P1",6]] last trade 100"
    `);
  });

  it("E4. in the auction the same rules hold, and nothing trades before its end", () => {
    expect(engineStory([buy(1, 100, 10), sell(2, 100, 4), auction, amendWhole(1, 6, 99), amendWhole(1, 12, 110), amendWhole(1, 4, 110), buy(3, 101, 5), amendWhole(3, 7), sell(4, 101, 6), phase("Closed")])).toMatchInlineSnapshot(`
      "e1. buy #1 10@100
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
      positions [["P2",-10],["P1",10]] last trade 101"
    `);
  });

  it("E5. the phase comes first: where amends are refused, one that would end the order is refused as well", () => {
    expect(engineStory([buy(1, 100, 10), sell(2, 100, 4), auction, phase("AuctionNoCancel"), amendWhole(1, 4), phase("Closed"), amendWhole(1, 4), phase("PreOpen"), amendWhole(1, 4), phase("Continuous"), amendWhole(1, 4)])).toMatchInlineSnapshot(`
      "e1. buy #1 10@100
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
      positions [["P2",-4],["P1",4]] last trade 100"
    `);
  });

  it("E6. an at-auction order has no price and is not in the book: it can only be cancelled", () => {
    expect(engineStory([auction, { type: "NewMarket", orderId: must(orderId(1)), participant: "P1" as never, side: "Buy", qty: must(qty(5)) }, amendWhole(1, 3), cancel(1)])).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=5%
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
      positions [] last trade -"
    `);
  });
});
