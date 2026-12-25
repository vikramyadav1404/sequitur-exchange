// Stories: the operator puts one trader out, and lets him in again (D92). One event cancels all of his orders and closes the door behind them.

import { describe, expect, it } from "vitest";
import { price, type EngineCommand } from "../../src/domain/types.js";
import { amendWhole, buy, cancel, cancelAll, disable, enable, halt, iocBuy, marketBuy, marketSell, must, resume, sell } from "../support/builders.js";
import { engineStory } from "../support/story.js";

const phase = (to: "PreOpen" | "Continuous" | "AuctionNoCancel" | "Closed"): EngineCommand => ({ type: "PhaseChange", to });
const auction: EngineCommand = { type: "PhaseChange", to: "AuctionInput", referencePrice: must(price(100)), bandPercent: 5 };
/** The next event closes the auction. */
const closesNext: EngineCommand = { type: "PhaseChange", to: "AuctionRandomClose", seed: 1, window: 1 };

describe("a trader who is disabled", () => {
  it("X1. his orders are gone and no new one gets in, whatever kind it is; the others trade on, and his position stays", () => {
    expect(engineStory([buy(1, 99, 5), sell(2, 101, 5), buy(3, 98, 1), sell(4, 99, 2), disable("P1"), buy(5, 101, 5), marketBuy(6, 1, "P1"), iocBuy(7, 101, 1, "P1"), amendWhole(1, 9), cancel(3), cancelAll("P1"), buy(8, 101, 1, "P3")])).toMatchInlineSnapshot(`
      "e1. buy #1 5@99
         Accepted #1
         | --------
         | BID 99 | #1:5
      e2. sell #2 5@101
         Accepted #2
         | ASK 101 | #2:5
         | ---------
         | BID  99 | #1:5
      e3. buy #3 1@98
         Accepted #3
         | ASK 101 | #2:5
         | ---------
         | BID  99 | #1:5
         | BID  98 | #3:1
      e4. sell #4 2@99
         Accepted #4
         Fill #1 <- #4 2@99
         | ASK 101 | #2:5
         | ---------
         | BID  99 | #1:3
         | BID  98 | #3:1
      e5. disable P1
         Disabled since e5
         Cancelled #1 (3 left)
         Cancelled #3 (1 left)
         All cancelled: 2
         | ASK 101 | #2:5
         | ---------
      e6. buy #5 5@101
         Rejected #5 (trader disabled)
         | ASK 101 | #2:5
         | ---------
      e7. market buy #6 1
         Rejected #6 (trader disabled)
         | ASK 101 | #2:5
         | ---------
      e8. ioc buy #7 1@101
         Rejected #7 (trader disabled)
         | ASK 101 | #2:5
         | ---------
      e9. amend #1 whole=9
         Rejected #1 (unknown orderId)
         | ASK 101 | #2:5
         | ---------
      e10. cancel #3
         Rejected #3 (unknown orderId)
         | ASK 101 | #2:5
         | ---------
      e11. cancel all orders of P1
         All cancelled: 0
         | ASK 101 | #2:5
         | ---------
      e12. buy #8 1@101 [P3]
         Accepted #8
         Fill #2 <- #8 1@101
         | ASK 101 | #2:4
         | ---------
      positions [["P2",-3],["P1",2],["P3",1]] last trade 101"
    `);
  });

  it("X2. when he is enabled he begins with nothing in the book, and a number that was refused is still free", () => {
    expect(engineStory([buy(1, 99, 5), disable("P1"), buy(2, 99, 1), enable("P1"), buy(2, 99, 1), cancel(1)])).toMatchInlineSnapshot(`
      "e1. buy #1 5@99
         Accepted #1
         | --------
         | BID 99 | #1:5
      e2. disable P1
         Disabled since e2
         Cancelled #1 (5 left)
         All cancelled: 1
         | (empty book)
      e3. buy #2 1@99
         Rejected #2 (trader disabled)
         | (empty book)
      e4. enable P1
         Enabled, he was disabled since e2
         | (empty book)
      e5. buy #2 1@99
         Accepted #2
         | --------
         | BID 99 | #2:1
      e6. cancel #1
         Rejected #1 (unknown orderId)
         | --------
         | BID 99 | #2:1
      positions [] last trade -"
    `);
  });

  it("X3. said twice, it says since when; and nobody is enabled who was not disabled", () => {
    expect(engineStory([enable("P1"), disable("P1"), disable("P2"), disable("P1"), enable("P1"), enable("P1"), sell(1, 100, 1, "P2")])).toMatchInlineSnapshot(`
      "e1. enable P1
         Enabled, but he was not disabled
         | (empty book)
      e2. disable P1
         Disabled since e2
         All cancelled: 0
         | (empty book)
      e3. disable P2
         Disabled since e3
         All cancelled: 0
         | (empty book)
      e4. disable P1
         Disabled since e2
         All cancelled: 0
         | (empty book)
      e5. enable P1
         Enabled, he was disabled since e2
         | (empty book)
      e6. enable P1
         Enabled, but he was not disabled
         | (empty book)
      e7. sell #1 1@100
         Rejected #1 (trader disabled)
         | (empty book)
      positions [] last trade -"
    `);
  });

  it("X4. in the part of an auction in which nobody can cancel the operator still can, also what waits for the uncross; a close that is due comes first", () => {
    expect(engineStory([auction, buy(1, 100, 3), marketBuy(2, 2, "P1"), sell(3, 100, 4), phase("AuctionNoCancel"), disable("P1"), closesNext, marketSell(4, 1, "P1"), phase("PreOpen")])).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=5%
         Phase -> AuctionInput
         | (empty book)
      e2. buy #1 3@100
         Accepted #1
         | ---------
         | BID 100 | #1:3
      e3. market buy #2 2
         Accepted #2
         | ---------
         | BID 100 | #1:3
      e4. sell #3 4@100
         Accepted #3
         | ASK 100 | #3:4
         | ---------
         | BID 100 | #1:3
      e5. phase AuctionNoCancel
         Phase -> AuctionNoCancel
         | ASK 100 | #3:4
         | ---------
         | BID 100 | #1:3
      e6. disable P1
         Disabled since e6
         Cancelled #1 (3 left)
         Cancelled #2 (2 left)
         All cancelled: 2
         | ASK 100 | #3:4
         | ---------
      e7. phase AuctionRandomClose seed=1 window=1
         Phase -> AuctionRandomClose
         | ASK 100 | #3:4
         | ---------
      e8. market sell #4 1 [P1]
         Uncrossed: nothing can trade
         Phase -> Closed
         Rejected #4 (trader disabled)
         | ASK 100 | #3:4
         | ---------
      e9. phase PreOpen
         Phase -> PreOpen
         | ASK 100 | #3:4
         | ---------
      positions [] last trade -"
    `);
    expect(engineStory([auction, buy(1, 100, 3), sell(2, 100, 2), phase("AuctionNoCancel"), closesNext, disable("P1")])).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=5%
         Phase -> AuctionInput
         | (empty book)
      e2. buy #1 3@100
         Accepted #1
         | ---------
         | BID 100 | #1:3
      e3. sell #2 2@100
         Accepted #2
         | ASK 100 | #2:2
         | ---------
         | BID 100 | #1:3
      e4. phase AuctionNoCancel
         Phase -> AuctionNoCancel
         | ASK 100 | #2:2
         | ---------
         | BID 100 | #1:3
      e5. phase AuctionRandomClose seed=1 window=1
         Phase -> AuctionRandomClose
         | ASK 100 | #2:2
         | ---------
         | BID 100 | #1:3
      e6. disable P1
         Uncrossed at 100, volume 2
         Fill (auction) sell #2 / buy #1 2@100
         Phase -> Closed
         Disabled since e6
         Cancelled #1 (1 left)
         All cancelled: 1
         | (empty book)
      positions [["P1",2],["P2",-2]] last trade 100"
    `);
  });

  it("X5. in a halted market it can be said, too. The halt is the first reason why an order is refused, and after it he is still out", () => {
    expect(engineStory([buy(1, 99, 5), halt, disable("P1"), buy(2, 99, 1), resume, buy(3, 99, 1), enable("P1"), buy(4, 99, 1)])).toMatchInlineSnapshot(`
      "e1. buy #1 5@99
         Accepted #1
         | --------
         | BID 99 | #1:5
      e2. halt
         Halted since e2
         | --------
         | BID 99 | #1:5
      e3. disable P1
         Disabled since e3
         Cancelled #1 (5 left)
         All cancelled: 1
         | (empty book)
      e4. buy #2 1@99
         Rejected #2 (market halted)
         | (empty book)
      e5. resume
         Resumed, it was halted since e2
         | (empty book)
      e6. buy #3 1@99
         Rejected #3 (trader disabled)
         | (empty book)
      e7. enable P1
         Enabled, he was disabled since e3
         | (empty book)
      e8. buy #4 1@99
         Accepted #4
         | --------
         | BID 99 | #4:1
      positions [] last trade -"
    `);
  });
});
