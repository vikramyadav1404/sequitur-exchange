// The smaller auction rules, one test each (transition table, seeded random close, bands,
// risk inside the auction, at-auction cancels, canonical form).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bandFor, canonicalPhase, closeAtFor, firstRandom, phaseFromCanonical, transitionAllowed, type TradingPhase } from "../../src/auction/phase.js";
import { PHASE_NAMES, type EngineCommand, type OrderId, type ParticipantId, type PhaseChange, type Price } from "../../src/domain/types.js";
import { amend, buy, cancel, marketBuy, sell } from "../support/builders.js";
import { engineStory } from "../support/story.js";

const phase = (to: "PreOpen" | "Continuous" | "AuctionNoCancel" | "Closed"): EngineCommand => ({ type: "PhaseChange", to }) as PhaseChange;
const auction = (referencePrice: number, bandPercent: number): EngineCommand => ({ type: "PhaseChange", to: "AuctionInput", referencePrice: referencePrice as Price, bandPercent });
const randomClose = (seed: number, window: number): EngineCommand => ({ type: "PhaseChange", to: "AuctionRandomClose", seed, window });
/** The last output line of each event, to keep these stories short. */
const outcomes = (cmds: EngineCommand[]) =>
  engineStory(cmds)
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("|"));

describe("phase rules", () => {
  it("the whole transition table", () => {
    const allowed = PHASE_NAMES.flatMap((from) => PHASE_NAMES.filter((to) => transitionAllowed(from, to)).map((to) => `${from}->${to}`));
    expect(allowed).toEqual([
      "PreOpen->Continuous",
      "Continuous->AuctionInput",
      "Continuous->Closed",
      "AuctionInput->AuctionNoCancel",
      "AuctionInput->Closed",
      "AuctionNoCancel->AuctionRandomClose",
      "AuctionNoCancel->Closed",
      "AuctionRandomClose->Closed",
      "Closed->PreOpen",
    ]);
  });

  it("the random close uses mulberry32's first output (same values as an independent implementation)", () => {
    expect([0, 1, 7, 42, 123456789].map(firstRandom)).toEqual([1144304738, 2693262067, 50271532, 2581720956, 1107202814]);
    expect([4294967295, 2147483648].map(firstRandom)).toEqual([3850105811, 3524353788]);
    expect([closeAtFor(10, 7, 3), closeAtFor(10, 0, 3), closeAtFor(10, 42, 3), closeAtFor(4, 123456789, 5)]).toEqual([12, 13, 11, 9]);
  });

  it("stage-1 band rounds inwards and never goes below 1", () => {
    expect([bandFor(100, 5), bandFor(99, 10), bandFor(3, 100), bandFor(1, 50)]).toEqual([[95, 105], [90, 108], [1, 6], [1, 1]]);
  });

  it("the band is exact for every reference price and ends at the largest price that exists", () => {
    const max = Number.MAX_SAFE_INTEGER;
    fc.assert(
      fc.property(fc.oneof(fc.integer({ min: 1, max }), fc.integer({ min: 1, max: 1000 })), fc.integer({ min: 1, max: 100 }), (ref, pct) => {
        const [r, x] = [BigInt(ref), BigInt(pct)];
        const lo = (r * (100n - x) + 99n) / 100n; // rounded up
        const hi = (r * (100n + x)) / 100n; // rounded down
        expect(bandFor(ref, pct).map(BigInt)).toEqual([lo < 1n ? 1n : lo, hi > BigInt(max) ? BigInt(max) : hi]);
      }),
      { numRuns: 1000 },
    );
  });

  it("canonical form of each phase, and back", () => {
    const o = { orderId: 4 as OrderId, participant: "bob" as ParticipantId, side: "Buy" as const, qty: 2 };
    const base = { kind: "ClosingAuction" as const, referencePrice: 100 as Price, band: [95, 105] as const as readonly [Price, Price], atAuction: [o] };
    const phases: TradingPhase[] = [
      { kind: "PreOpen" },
      { kind: "Continuous" },
      { kind: "Closed" },
      { ...base, stage: { kind: "Input" } },
      { ...base, stage: { kind: "NoCancel", lo: 98 as Price, hi: 102 as Price } },
      { ...base, stage: { kind: "RandomClose", lo: 98 as Price, hi: 102 as Price, closeAt: 17 } },
    ];
    expect(phases.map((p) => JSON.stringify(canonicalPhase(p)))).toEqual([
      '["PreOpen"]',
      '["Continuous"]',
      '["Closed"]',
      '["ClosingAuction","Input",100,[95,105],null,null,[[4,"bob","Buy",2]]]',
      '["ClosingAuction","NoCancel",100,[95,105],[98,102],null,[[4,"bob","Buy",2]]]',
      '["ClosingAuction","RandomClose",100,[95,105],[98,102],17,[[4,"bob","Buy",2]]]',
    ]);
    for (const p of phases) expect(phaseFromCanonical(canonicalPhase(p))).toEqual(p);
    expect(() => phaseFromCanonical(["Lunch"])).toThrow('unknown phase "Lunch"');
  });
});

describe("auction rule stories", () => {
  it("B1. a second RandomClose while in RandomClose is rejected; with seed 7 the close falls two events later", () => {
    expect(outcomes([auction(100, 10), buy(1, 101, 1), sell(2, 100, 1), phase("AuctionNoCancel"), randomClose(7, 3), randomClose(7, 3), buy(3, 100, 1)]).join("\n")).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=10%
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
      positions [["P1",1],["P2",-1]] last trade 100"
    `);
  });

  it("B2. the band is inclusive at both ends; amends outside the band are refused", () => {
    expect(outcomes([auction(100, 5), buy(1, 105, 1), sell(2, 95, 1), amend(1, { price: 106 }), amend(1, { price: 94 }), amend(2, { price: 105 }), amend(1, { price: 95 })]).join("\n")).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=5%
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
      positions [] last trade -"
    `);
  });

  it("B3. if one side is empty at the end of Input, NoCancel keeps the stage-1 band", () => {
    expect(outcomes([auction(100, 5), buy(1, 101, 1), phase("AuctionNoCancel"), sell(2, 95, 1), sell(3, 94, 1)]).join("\n")).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=5%
         Phase -> AuctionInput
      e2. buy #1 1@101
         Accepted #1
      e3. phase AuctionNoCancel
         Phase -> AuctionNoCancel
      e4. sell #2 1@95
         Accepted #2
      e5. sell #3 1@94
         Rejected #3 (outside auction price limit)
      positions [] last trade -"
    `);
  });

  it("B4. risk limits apply in the auction too, counting waiting at-auction orders", () => {
    expect(
      outcomes([{ type: "ConfigSet", config: { maxAbsPosition: 4, maxOrderQty: 3 } }, auction(100, 10), marketBuy(1, 3), buy(2, 100, 2), buy(3, 100, 1), sell(4, 100, 9), amend(3, { qty: 5 })]).join("\n"),
    ).toMatchInlineSnapshot(`
      "e1. config {"maxAbsPosition":4,"maxOrderQty":3}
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
      positions [] last trade -"
    `);
  });

  it("B6. only the participant's own at-auction orders on the same side count toward its position limit; an at-auction order above the qty limit is refused", () => {
    expect(
      outcomes([{ type: "ConfigSet", config: { maxAbsPosition: 3, maxOrderQty: 3 } }, auction(100, 10), marketBuy(1, 3, "bob"), sell(2, 100, 3, "alice"), buy(3, 100, 3, "alice"), marketBuy(4, 4, "carol")]).join("\n"),
    ).toMatchInlineSnapshot(`
      "e1. config {"maxAbsPosition":3,"maxOrderQty":3}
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
      positions [] last trade -"
    `);
  });

  it("B8. an at-auction order with an id that was used before is refused, also if that order is gone", () => {
    expect(outcomes([buy(1, 99, 1), auction(100, 10), marketBuy(1, 1), marketBuy(2, 1), marketBuy(2, 3), cancel(2), marketBuy(2, 1)]).join("\n")).toMatchInlineSnapshot(`
      "e1. buy #1 1@99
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
      positions [] last trade -"
    `);
  });

  it("B7. cancelling one at-auction order leaves the others waiting for the uncross", () => {
    expect(outcomes([auction(100, 10), marketBuy(1, 1), marketBuy(2, 1), sell(3, 100, 2), cancel(1), phase("Closed")]).join("\n")).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=10%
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
      positions [["P1",1],["P2",-1]] last trade 100"
    `);
  });

  it("B5. in Input a cancel works on limit orders and on at-auction orders; cancelled orders take no part in the uncross", () => {
    expect(outcomes([auction(100, 10), buy(1, 100, 2), marketBuy(2, 2), sell(3, 100, 4), cancel(1), cancel(2), phase("Closed")]).join("\n")).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=10%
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
      positions [] last trade -"
    `);
  });
});
