// Expect-style stories: each scenario prints, after every command, the command, its outputs and
// the book. Runs on BOTH books; the inline snapshot is shared, so both must tell the same story.

import { describe, expect, it } from "vitest";
import { BOOKS, buy, cancel, iocBuy, iocSell, marketBuy, marketSell, sell } from "../support/builders.js";
import { story } from "../support/story.js";

describe.each(BOOKS)("%s book - stories", (_name, makeBook) => {
  it("S1. IOC sweeps two levels, then the rest is cancelled", () => {
    expect(story(makeBook(), [sell(1, 100, 2), sell(2, 101, 3), sell(3, 103, 1), iocBuy(4, 101, 9)])).toMatchInlineSnapshot(`
      "1. sell #1 2@100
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
         | ---------"
    `);
  });

  it("S2. cancel after a partial fill returns only what was left", () => {
    expect(story(makeBook(), [buy(1, 100, 10), sell(2, 100, 4), cancel(1)])).toMatchInlineSnapshot(`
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
         | (empty book)"
    `);
  });

  it("S3. the id of a fully filled order can't be used again", () => {
    expect(story(makeBook(), [sell(1, 100, 2), buy(2, 100, 2), sell(1, 100, 5), buy(2, 99, 1)])).toMatchInlineSnapshot(`
      "1. sell #1 2@100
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
         | (empty book)"
    `);
  });

  it("S4. market buy when the ask side is empty", () => {
    expect(story(makeBook(), [buy(1, 99, 3), marketBuy(2, 5)])).toMatchInlineSnapshot(`
      "1. buy #1 3@99
         Accepted #1
         | --------
         | BID 99 | #1:3
      2. market buy #2 5
         Accepted #2
         Cancelled #2 (5 left)
         | --------
         | BID 99 | #1:3"
    `);
  });

  it("S5. market sell when the bid side is empty", () => {
    expect(story(makeBook(), [sell(1, 101, 3), marketSell(2, 2)])).toMatchInlineSnapshot(`
      "1. sell #1 3@101
         Accepted #1
         | ASK 101 | #1:3
         | ---------
      2. market sell #2 2
         Accepted #2
         Cancelled #2 (2 left)
         | ASK 101 | #1:3
         | ---------"
    `);
  });

  it("S6. a maker keeps its queue place after a partial fill; a later order queues behind it", () => {
    expect(story(makeBook(), [sell(1, 100, 5), buy(2, 100, 2), sell(3, 100, 1), buy(4, 100, 4)])).toMatchInlineSnapshot(`
      "1. sell #1 5@100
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
         | (empty book)"
    `);
  });

  it("S7. a limit sell crosses two bid levels and the rest rests", () => {
    expect(story(makeBook(), [buy(1, 102, 1), buy(2, 101, 1), buy(3, 99, 1), sell(4, 100, 5)])).toMatchInlineSnapshot(`
      "1. buy #1 1@102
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
         | BID  99 | #3:1"
    `);
  });

  it("S8. wiping out the best level makes the next level best", () => {
    expect(story(makeBook(), [sell(1, 100, 2), sell(2, 102, 2), buy(3, 100, 2), buy(4, 102, 1)])).toMatchInlineSnapshot(`
      "1. sell #1 2@100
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
         | ---------"
    `);
  });

  it("S9. cancelling the only order of the best level", () => {
    expect(story(makeBook(), [buy(1, 100, 1), buy(2, 98, 1), cancel(1), sell(3, 98, 1)])).toMatchInlineSnapshot(`
      "1. buy #1 1@100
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
         | (empty book)"
    `);
  });

  it("S10. cancelling the head of a level: the next order fills first", () => {
    expect(story(makeBook(), [buy(1, 100, 1), buy(2, 100, 2), cancel(1), sell(3, 100, 1)])).toMatchInlineSnapshot(`
      "1. buy #1 1@100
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
         | BID 100 | #2:1"
    `);
  });

  it("S11. cancelling the tail of a level", () => {
    expect(story(makeBook(), [sell(1, 100, 1), sell(2, 100, 2), cancel(2), buy(3, 100, 2)])).toMatchInlineSnapshot(`
      "1. sell #1 1@100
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
         | BID 100 | #3:1"
    `);
  });

  it("S12. price boundary: a buy exactly at the best ask crosses, one tick lower does not", () => {
    expect(story(makeBook(), [sell(1, 100, 2), buy(2, 99, 1), buy(3, 100, 1)])).toMatchInlineSnapshot(`
      "1. sell #1 2@100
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
         | BID  99 | #2:1"
    `);
  });

  it("S13. price boundary: a sell exactly at the best bid crosses, one tick higher does not", () => {
    expect(story(makeBook(), [buy(1, 100, 2), sell(2, 101, 1), sell(3, 100, 1)])).toMatchInlineSnapshot(`
      "1. buy #1 2@100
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
         | BID 100 | #1:1"
    `);
  });

  it("S14. FIFO does not care who sent the order", () => {
    expect(story(makeBook(), [buy(1, 100, 1, "alice"), buy(2, 100, 1, "bob"), buy(3, 100, 1, "alice"), sell(4, 100, 2, "carol")])).toMatchInlineSnapshot(`
      "1. buy #1 1@100 [alice]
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
         | BID 100 | #3:1"
    `);
  });

  it("S15. a taker cancels its own resting remainder after a sweep", () => {
    expect(story(makeBook(), [sell(1, 100, 1), sell(2, 101, 1), buy(3, 101, 5), cancel(3)])).toMatchInlineSnapshot(`
      "1. sell #1 1@100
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
         | (empty book)"
    `);
  });

  it("S16. IOC with nothing on the other side", () => {
    expect(story(makeBook(), [sell(1, 105, 1), iocSell(2, 100, 3)])).toMatchInlineSnapshot(`
      "1. sell #1 1@105
         Accepted #1
         | ASK 105 | #1:1
         | ---------
      2. ioc sell #2 3@100
         Accepted #2
         Cancelled #2 (3 left)
         | ASK 105 | #1:1
         | ---------"
    `);
  });

  it("S17. market order bigger than three levels", () => {
    expect(story(makeBook(), [buy(1, 100, 1), buy(2, 99, 2), buy(3, 98, 3), marketSell(4, 10)])).toMatchInlineSnapshot(`
      "1. buy #1 1@100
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
         | (empty book)"
    `);
  });

  it("S18. the id of a market order is burned too", () => {
    expect(story(makeBook(), [marketBuy(1, 1), buy(1, 100, 1), cancel(1)])).toMatchInlineSnapshot(`
      "1. market buy #1 1
         Accepted #1
         Cancelled #1 (1 left)
         | (empty book)
      2. buy #1 1@100
         Rejected #1 (duplicate orderId)
         | (empty book)
      3. cancel #1
         Rejected #1 (unknown orderId)
         | (empty book)"
    `);
  });

  it("S19. cancel of an unknown id leaves the book untouched", () => {
    expect(story(makeBook(), [buy(1, 100, 1), sell(2, 103, 1), cancel(77)])).toMatchInlineSnapshot(`
      "1. buy #1 1@100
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
         | BID 100 | #1:1"
    `);
  });

  it("S20. a deep cross trades at each maker's price (price improvement for the taker)", () => {
    expect(story(makeBook(), [sell(1, 98, 1), sell(2, 99, 1), buy(3, 105, 2)])).toMatchInlineSnapshot(`
      "1. sell #1 1@98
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
         | (empty book)"
    `);
  });

  it("S21. the same participant on both sides: by default the resting order is cancelled, no trade (D30)", () => {
    expect(story(makeBook(), [sell(1, 100, 2, "alice"), buy(2, 100, 1, "alice")])).toMatchInlineSnapshot(`
      "1. sell #1 2@100 [alice]
         Accepted #1
         | ASK 100 | #1:2
         | ---------
      2. buy #2 1@100 [alice]
         Accepted #2
         Cancelled #1 (2 left) [self-match]
         | ---------
         | BID 100 | #2:1"
    `);
  });

  it("S22. a cancelled order's id stays burned", () => {
    expect(story(makeBook(), [buy(1, 100, 1), cancel(1), buy(1, 100, 1), cancel(1)])).toMatchInlineSnapshot(`
      "1. buy #1 1@100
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
         | (empty book)"
    `);
  });
});
