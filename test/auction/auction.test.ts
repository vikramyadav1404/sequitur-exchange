// Trading phases and the closing auction through the engine (D42, D43).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { closeAtFor, firstRandom } from "../../src/auction/phase.js";
import { OrderBook } from "../../src/book/orderBook.js";
import { ReferenceBook } from "../../src/reference/referenceBook.js";
import { indicative } from "../../src/engine/engine.js";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { MemoryLogWriter, parseLog } from "../../src/log/eventLog.js";
import { aggregateL2, FeedPublisher } from "../../src/marketdata/feed.js";
import { MarketDataClient } from "../../src/marketdata/client.js";
import { PositionProjection } from "../../src/projection/positions.js";
import { replayEvents, stateHash } from "../../src/replay/replay.js";
import { decodeSnapshot, encodeSnapshot } from "../../src/storage/snapshot.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { RejectReason, type Amend, type Command, type EngineCommand, type NewLimit, type OrderId, type PhaseChange, type Price, type Qty, type StpMode } from "../../src/domain/types.js";
import { checkCommands, propParams, showCommand } from "../gen/commands.js";
import { amend, buy, cancel, fokBuy, iocSell, marketBuy, marketSell, postBuy, sell, who } from "../support/builders.js";
import { engineStory, showFeed } from "../support/story.js";

const phase = (to: "PreOpen" | "Continuous" | "AuctionNoCancel" | "Closed"): EngineCommand => ({ type: "PhaseChange", to }) as PhaseChange;
const auction = (referencePrice: number, bandPercent: number): EngineCommand => ({ type: "PhaseChange", to: "AuctionInput", referencePrice: referencePrice as Price, bandPercent });
const randomClose = (seed: number, window: number): EngineCommand => ({ type: "PhaseChange", to: "AuctionRandomClose", seed, window });

describe("trading phase stories", () => {
  it("A1. phases accept only their commands; an illegal phase change is rejected", () => {
    expect(
      engineStory([buy(1, 100, 2), phase("Closed"), buy(2, 100, 1), amend(1, { qty: 1 }), phase("Continuous"), phase("PreOpen"), cancel(1), buy(3, 99, 1), phase("Continuous"), buy(4, 99, 1)]),
    ).toMatchInlineSnapshot(`
      "e1. buy #1 2@100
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
      positions [] last trade -"
    `);
  });

  it("A2. auction input: limit orders inside the band rest WITHOUT matching (the book may cross); IOC, FOK and post-only are refused", () => {
    expect(
      engineStory([auction(100, 5), buy(1, 104, 3), sell(2, 98, 2), sell(3, 106, 1), buy(4, 94, 1), iocSell(5, 100, 1), fokBuy(6, 100, 1), postBuy(7, 99, 1)]),
    ).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=5%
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
      positions [] last trade -"
    `);
  });

  it("A3. cancel and amend are allowed in Input; in NoCancel new limits must lie between the lowest ask and the highest bid", () => {
    expect(
      engineStory([auction(100, 10), buy(1, 103, 3), sell(2, 99, 2), marketBuy(3, 2), cancel(3), amend(1, { price: 102 }), phase("AuctionNoCancel"), cancel(1), amend(1, { qty: 1 }), buy(4, 98, 1), sell(5, 101, 1)]),
    ).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=10%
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
      positions [] last trade -"
    `);
  });

  it("A4. an early close uncrosses at one price; unfilled at-auction orders are cancelled; positions follow the fills", () => {
    expect(engineStory([buy(9, 90, 1, "dave"), auction(100, 10), buy(1, 102, 4, "alice"), marketBuy(2, 3, "bob"), sell(3, 99, 5, "carol"), marketSell(4, 1, "erin"), phase("Closed")])).toMatchInlineSnapshot(`
      "e1. buy #9 1@90 [dave]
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
      positions [["bob",3],["erin",-1],["carol",-5],["alice",3]] last trade 102"
    `);
  });

  it("A5. the random close falls at a seeded event: the uncross happens before that event, which then sees Closed", () => {
    const at = closeAtFor(6, 42, 3);
    expect([firstRandom(42) % 3, at]).toEqual([firstRandom(42) % 3, 7 + (firstRandom(42) % 3)]);
    const cmds: EngineCommand[] = [auction(100, 10), buy(1, 101, 2), sell(2, 100, 2), phase("AuctionNoCancel"), buy(3, 100, 1), randomClose(42, 3), sell(4, 100, 1), sell(5, 100, 1), sell(6, 100, 1), sell(7, 100, 1)];
    expect(`closeAt ${at}\n${engineStory(cmds)}`).toMatchInlineSnapshot(`
      "closeAt 7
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
      positions [["P1",2],["P2",-2]] last trade 101"
    `);
  });

  it("A6. an auction with nothing to match uncrosses with no trades; the waiting at-auction order is cancelled", () => {
    expect(engineStory([auction(100, 10), buy(1, 99, 1), marketBuy(2, 1), phase("Closed")])).toMatchInlineSnapshot(`
      "e1. phase AuctionInput ref=100 band=10%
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
      positions [] last trade -"
    `);
  });

  it("A8. in continuous trading an order never trades with one of the same trader; in the uncross it does, whatever its mode says, and only what he trades with others changes his position", () => {
    const stp = (c: Command, mode: StpMode): EngineCommand => ({ ...c, stp: mode }) as NewLimit;
    expect(
      engineStory([buy(1, 100, 4), stp(sell(2, 100, 1, "P1"), "CancelAggressing"), auction(100, 5), sell(3, 100, 1), marketSell(4, 1, "P1"), stp(sell(5, 99, 2, "P1"), "CancelBoth"), phase("Closed")]),
    ).toMatchInlineSnapshot(`
      "e1. buy #1 4@100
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
      positions [["P1",1],["P2",-1]] last trade 100"
    `);
  });

  it("A7. the feed publishes the indicative price and imbalance during the call", () => {
    const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    const feed = new FeedPublisher();
    const client = new MarketDataClient();
    const lines: string[] = [];
    for (const c of [auction(100, 10), buy(1, 102, 4), sell(2, 99, 1), marketSell(3, 2), phase("Closed")]) {
      const before = aggregateL2(ex.current().book.snapshot());
      const { event, outputs } = ex.submit(c);
      for (const m of feed.publish(event, outputs, before, aggregateL2(ex.current().book.snapshot()), indicative(ex.current()))) {
        client.apply(m);
        lines.push(showFeed(m));
      }
    }
    expect(lines.join("\n")).toMatchInlineSnapshot(`
      "f1 e1 Indicative - vol 0 imbalance 0
      f2 e2 L2 Buy 102 -> 4
      f3 e2 Indicative - vol 0 imbalance 0
      f4 e3 L2 Sell 99 -> 1
      f5 e3 Indicative 102 vol 1 imbalance 3 Buy
      f6 e4 Indicative 102 vol 3 imbalance 1 Buy
      f7 e5 Trade 2@102 aggressor=Auction
      f8 e5 Trade 1@102 aggressor=Auction
      f9 e5 L2 Buy 102 -> 1
      f10 e5 L2 Sell 99 -> 0"
    `);
    expect(client.indicative?.price).toBe(102);
  });
});

/** Engine-level sequences with phases: continuous orders, then an auction (input, no-cancel, random close). */
const auctionRunArb: fc.Arbitrary<EngineCommand[]> = fc
  .tuple(
    fc.array(fc.record({ k: fc.constantFrom("limit", "market", "cancel", "amend", "ioc"), w: fc.nat(2), buy: fc.boolean(), px: fc.integer({ min: 94, max: 106 }), q: fc.integer({ min: 1, max: 6 }), pick: fc.nat() }), {
      maxLength: 40,
      size: "max",
    }),
    fc.integer({ min: 3, max: 15 }), // when the auction starts
    fc.integer({ min: 1, max: 20 }), // band %
    fc.nat(0xffffffff),
    fc.integer({ min: 1, max: 6 }),
    fc.boolean(), // early close?
  )
  .map(([ops, start, band, seed, window, early]) => {
    const out: EngineCommand[] = [];
    let id = 1;
    const ids: number[] = [];
    const third = Math.floor((ops.length - start) / 3);
    ops.forEach((op, i) => {
      if (i === start) out.push(auction(100, band));
      if (i === start + third && i > start) out.push(phase("AuctionNoCancel"));
      if (i === start + 2 * third && i > start + third) out.push(randomClose(seed, window));
      const p = `P${op.w + 1}`;
      const pick = (ids[op.pick % Math.max(1, ids.length)] ?? 999) as number;
      if (op.k === "limit") (ids.push(id), out.push(op.buy ? buy(id++, op.px, op.q, p) : sell(id++, op.px, op.q, p)));
      else if (op.k === "market") (ids.push(id), out.push(op.buy ? marketBuy(id++, op.q, p) : marketSell(id++, op.q, p)));
      else if (op.k === "ioc") (ids.push(id), out.push(iocSell(id++, op.px, op.q, p)));
      else if (op.k === "cancel") out.push(cancel(pick));
      else out.push(amend(pick, { price: op.px }));
    });
    if (early || out.every((c) => c.type !== "PhaseChange" || c.to !== "AuctionRandomClose")) out.push(phase("Closed"));
    return out;
  });

const params = propParams<EngineCommand[]>(150);

describe("auction properties (engine)", () => {
  it("replay of the log gives the same outputs and hash; after the close the book is not crossed; positions sum to zero", () => {
    checkCommands(
      auctionRunArb,
      (cmds) => {
        const log = new MemoryLogWriter();
        const ex = new LiveExchange(new FakeClock(), log);
        const proj = new PositionProjection();
        const outputs = cmds.map((c) => {
          const r = ex.submit(c);
          proj.apply(r.event, r.outputs);
          for (const o of r.outputs) {
            if (o.type === "Fill" && o.auction === true) {
              const u = r.outputs.find((x) => x.type === "Uncrossed");
              if (u === undefined || u.type !== "Uncrossed" || u.price !== o.price) throw new Error(`auction fill not at the uncross price: ${showCommand(c)}`);
            }
          }
          const st = ex.current();
          if (st.phase.kind !== "ClosingAuction") {
            const s = st.book.snapshot();
            const bb = s.bids[0]?.price;
            const ba = s.asks[0]?.price;
            if (bb !== undefined && ba !== undefined && bb >= ba) throw new Error(`crossed book (${bb} >= ${ba}) in ${st.phase.kind} after ${showCommand(c)}`);
          }
          expect(proj.report().reduce((n, x) => n + x.position, 0)).toBe(0);
          return r.outputs;
        });
        const events = parseLog(log.text());
        if (!events.ok) throw new Error(events.error.join("\n"));
        const rep = replayEvents(events.value);
        expect(rep.outputs).toEqual(outputs);
        expect(stateHash(rep.state)).toBe(stateHash(ex.current()));
      },
      params,
    );
  });

  it("whose orders they are makes no difference in the uncross: the same price, the same fills, and nobody's order is cancelled because of it", () => {
    type Entered = { side: "Buy" | "Sell"; px: number | null; qty: number; by: number };
    let own = 0; // trades of somebody with himself
    fc.assert(
      fc.property(fc.array(fc.record<Entered>({ side: fc.constantFrom("Buy" as const, "Sell" as const), px: fc.option(fc.integer({ min: 95, max: 105 })), qty: fc.integer({ min: 1, max: 9 }), by: fc.integer({ min: 1, max: 3 }) }), { minLength: 1, maxLength: 25, size: "max" }), (orders) => {
        const run = (nameOf: (i: number, by: number) => string) => {
          const lx = new LiveExchange(new FakeClock(), new MemoryLogWriter(), 10);
          lx.submit(auction(100, 10));
          orders.forEach(({ side, px, qty, by }, i) => lx.submit(px === null ? (side === "Buy" ? marketBuy : marketSell)(i + 1, qty, nameOf(i, by)) : (side === "Buy" ? buy : sell)(i + 1, px, qty, nameOf(i, by))));
          return lx.submit(phase("Closed")).outputs;
        };
        const three = run((_, by) => `P${by}`);
        expect(three).toEqual(run((i) => `P${i + 1}`)); // everybody has one order
        expect(three).toEqual(run(() => "P1")); // all are from one trader
        expect(three.some((o) => o.type === "Cancelled" && o.selfMatch === true)).toBe(false);
        for (const o of three) if (o.type === "Fill" && orders[o.makerId - 1]?.by === orders[o.takerId - 1]?.by) own++;
      }),
      propParams<Entered[]>(300),
    );
    expect(own).toBeGreaterThan(100);
  });

  it("a snapshot taken at any point of an auction restores the same state, at-auction orders included", () => {
    checkCommands(
      auctionRunArb,
      (cmds) => {
        const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
        for (const c of cmds) {
          ex.submit(c);
          const back = decodeSnapshot(encodeSnapshot(ex.current()));
          if (!back.ok) throw new Error(`${back.error} after ${showCommand(c)}`);
          expect(back.value.phase).toEqual(ex.current().phase);
        }
      },
      propParams<EngineCommand[]>(60),
    );
  });
});

/** Structure checks on the real book that a snapshot cannot see (level totals, links, id map). */
function structureProblems(book: OrderBook): string[] {
  const problems: string[] = [];
  const internals = book.internals();
  const resting = new Set<number>();
  for (const side of ["Buy", "Sell"] as const) {
    for (const l of internals.sides[side].levels) {
      const sum = l.forward.reduce((acc, o) => acc + o.remaining, 0);
      if (sum !== l.totalQty) problems.push(`${side} ${l.price}: totalQty ${l.totalQty} != sum ${sum}`);
      if ([...l.backward].reverse().join(",") !== l.forward.map((o) => o.orderId).join(",")) problems.push(`${side} ${l.price}: links disagree`);
      for (const o of l.forward) resting.add(o.orderId);
    }
  }
  for (const e of internals.byId) if (!e.linked || !resting.has(e.orderId)) problems.push(`id map entry #${e.orderId} is not linked/resting`);
  if (internals.byId.length !== resting.size) problems.push(`id map has ${internals.byId.length} entries, book has ${resting.size} orders`);
  return problems;
}

type AuctionBook = OrderBook | ReferenceBook;
const AUCTION_BOOKS: [string, () => AuctionBook][] = [
  ["reference", () => new ReferenceBook()],
  ["real", () => new OrderBook()],
  ["real (tick ladder)", () => new OrderBook({ kind: "ladder", lo: 98 as Price, hi: 102 as Price })],
];
const lim = (id: number, side: "Buy" | "Sell", px: number, q: number): NewLimit => ({ type: "NewLimit", orderId: id as OrderId, participant: who("P1"), side, price: px as Price, qty: q as Qty });
const ids = (b: AuctionBook, side: "bids" | "asks") => b.snapshot()[side].map((l) => `${l.price}:${l.orders.map((o) => `#${o.orderId}x${o.qty}`).join(" ")}`);

describe.each(AUCTION_BOOKS)("%s book - auction book methods (examples)", (_name, make) => {
  it("an id is reserved once: a second reserve or auction rest with that id is refused", () => {
    const b = make();
    expect(b.reserveId(1 as OrderId, who("P1"))).toBe(true);
    expect(b.reserveId(1 as OrderId, who("P1"))).toBe(false);
    expect(b.auctionRest(lim(1, "Buy", 100, 2))).toEqual([{ type: "Rejected", orderId: 1, reason: RejectReason.DuplicateOrderId }]);
    expect(b.auctionRest(lim(2, "Buy", 100, 2))).toEqual([{ type: "Accepted", orderId: 2 }]);
    expect(b.auctionRest(lim(2, "Sell", 101, 2))).toEqual([{ type: "Rejected", orderId: 2, reason: RejectReason.DuplicateOrderId }]);
    expect(ids(b, "bids")).toEqual(["100:#2x2"]);
  });

  it("auction amend: smaller qty keeps the queue place, more qty or a new price goes to the tail; unknown id is rejected", () => {
    const b = make();
    for (const c of [lim(1, "Buy", 100, 5), lim(2, "Buy", 100, 5), lim(3, "Buy", 100, 5)]) b.auctionRest(c);
    expect(b.auctionAmend({ type: "Amend", orderId: 1 as OrderId, newQty: 2 as Qty })).toEqual([{ type: "Amended", orderId: 1, side: "Buy", price: 100, qty: 2 }]);
    expect(b.auctionAmend({ type: "Amend", orderId: 2 as OrderId, newQty: 5 as Qty })).toEqual([{ type: "Amended", orderId: 2, side: "Buy", price: 100, qty: 5 }]);
    expect(ids(b, "bids")).toEqual(["100:#1x2 #2x5 #3x5"]);
    b.auctionAmend({ type: "Amend", orderId: 1 as OrderId, newQty: 3 as Qty });
    expect(ids(b, "bids")).toEqual(["100:#2x5 #3x5 #1x3"]);
    b.auctionAmend({ type: "Amend", orderId: 2 as OrderId, newPrice: 99 as Price });
    expect(ids(b, "bids")).toEqual(["100:#3x5 #1x3", "99:#2x5"]);
    expect(b.auctionAmend({ type: "Amend", orderId: 9 as OrderId, newQty: 1 as Qty })).toEqual([{ type: "Rejected", orderId: 9, reason: RejectReason.UnknownOrderId }]);
    if (b instanceof OrderBook) expect(structureProblems(b)).toEqual([]);
  });

  it("auction fill takes lots off a resting order and removes it when done; a fill of a non-resting order is an error", () => {
    const b = make();
    for (const c of [lim(1, "Sell", 101, 4), lim(2, "Sell", 101, 1)]) b.auctionRest(c);
    b.auctionFill(1 as OrderId, 3);
    expect(ids(b, "asks")).toEqual(["101:#1x1 #2x1"]);
    b.auctionFill(1 as OrderId, 1);
    expect(ids(b, "asks")).toEqual(["101:#2x1"]);
    if (b instanceof OrderBook) expect(structureProblems(b)).toEqual([]);
    expect(() => b.auctionFill(1 as OrderId, 1)).toThrow("#1");
  });
});

describe("snapshot helper lists are sorted by id", () => {
  it("ownerList and filledList are sorted by id even when ids arrive out of order", () => {
    const b = new OrderBook();
    const p2 = (id: number, side: "Buy" | "Sell", px: number, q: number): NewLimit => ({ ...lim(id, side, px, q), participant: who("P2") });
    for (const c of [lim(9, "Sell", 101, 5), lim(3, "Buy", 99, 5), p2(7, "Buy", 101, 2), p2(4, "Sell", 99, 2)]) b.apply(c);
    // #9 and #3 are both partly filled (3 left each); #7 and #4 traded fully
    expect(b.ownerList()).toEqual([[3, "P1"], [4, "P2"], [7, "P2"], [9, "P1"]]);
    expect(b.filledList()).toEqual([[3, 2], [9, 2]]);
  });

  it("restingOrder reports side, price, remaining qty and participant", () => {
    const b = new OrderBook();
    b.apply(lim(1, "Sell", 101, 5));
    b.apply({ type: "NewLimit", orderId: 2 as OrderId, participant: who("P2"), side: "Buy", price: 101 as Price, qty: 2 as Qty });
    expect(b.restingOrder(1 as OrderId)).toEqual({ side: "Sell", price: 101, qty: 3, participant: "P1" });
    expect(b.restingOrder(2 as OrderId)).toBeUndefined();
    expect([1, 2, 9].map((id) => b.filledOf(id as OrderId))).toEqual([2, 0, 0]); // the second one is finished, and there is no ninth
  });
});

describe("auction book methods: real book = reference book (differential)", () => {
  it("auctionRest, auctionAmend, auctionFill and cancel leave both books identical", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ k: fc.constantFrom("rest", "amend", "fill", "cancel"), buy: fc.boolean(), px: fc.integer({ min: 98, max: 102 }), q: fc.integer({ min: 1, max: 6 }), pick: fc.nat() }), { maxLength: 50, size: "max" }),
        (ops) => {
          const real = new OrderBook();
          const ref = new ReferenceBook();
          let id = 1;
          for (const op of ops) {
            const live = real.snapshot();
            const resting = [...live.bids, ...live.asks].flatMap((l) => l.orders);
            const target = resting[op.pick % Math.max(1, resting.length)];
            if (op.k === "rest") {
              const c: NewLimit = { type: "NewLimit", orderId: id++ as OrderId, participant: who("P1"), side: op.buy ? "Buy" : "Sell", price: op.px as Price, qty: op.q as Qty };
              expect(real.auctionRest(c)).toEqual(ref.auctionRest(c));
            } else if (op.k === "amend" && target !== undefined) {
              const c: Amend = { type: "Amend", orderId: target.orderId, ...(op.q % 2 === 0 ? { newPrice: op.px as Price } : { newQty: op.q as Qty }) };
              expect(real.auctionAmend(c)).toEqual(ref.auctionAmend(c));
            } else if (op.k === "fill" && target !== undefined) {
              const q = Math.min(op.q, target.qty);
              real.auctionFill(target.orderId, q);
              ref.auctionFill(target.orderId, q);
            } else if (op.k === "cancel" && target !== undefined) {
              expect(real.apply(cancel(target.orderId))).toEqual(ref.apply(cancel(target.orderId)));
            }
            expect(real.snapshot()).toEqual(ref.snapshot());
            expect(structureProblems(real)).toEqual([]);
          }
        },
      ),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 300) },
    );
  });
});
