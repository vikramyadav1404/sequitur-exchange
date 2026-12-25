import { describe, expect, it } from "vitest";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { MemoryLogWriter } from "../../src/log/eventLog.js";
import { MarketDataClient } from "../../src/marketdata/client.js";
import { aggregateL2, FeedPublisher, levelsOf, type FeedMessage } from "../../src/marketdata/feed.js";
import { L3Client, L3Publisher, toL3Book } from "../../src/marketdata/l3.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { haltMix } from "../../src/sim/haltMix.js";
import type { Command, Price, Qty, SeqNo } from "../../src/domain/types.js";
import { checkCommands, commandsArb, showCommand } from "../gen/commands.js";
import { buy, cancel, marketBuy, sell } from "../support/builders.js";

/** Run commands through the live exchange and the feed; call `each` after every event. */
function runWithFeed(cmds: readonly Command[], each?: (msgs: FeedMessage[], ex: LiveExchange, cmd: Command) => void): FeedMessage[] {
  const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
  const feed = new FeedPublisher();
  const all: FeedMessage[] = [];
  for (const c of cmds) {
    const before = aggregateL2(ex.current().book.snapshot());
    const { event, outputs } = ex.submit(c);
    const msgs = feed.publish(event, outputs, before, aggregateL2(ex.current().book.snapshot()));
    all.push(...msgs);
    each?.(msgs, ex, c);
  }
  return all;
}

describe("feed (examples)", () => {
  it("emits trades first, then L2 changes best -> worst", () => {
    const msgs = runWithFeed([sell(1, 101, 2), sell(2, 100, 3), buy(3, 99, 1), marketBuy(4, 4), cancel(3)]);
    expect(msgs.map((m) => JSON.stringify(m))).toMatchInlineSnapshot(`
      [
        "{"type":"L2Update","seq":1,"eventSeq":1,"side":"Sell","price":101,"newTotalQty":2}",
        "{"type":"L2Update","seq":2,"eventSeq":2,"side":"Sell","price":100,"newTotalQty":3}",
        "{"type":"L2Update","seq":3,"eventSeq":3,"side":"Buy","price":99,"newTotalQty":1}",
        "{"type":"Trade","seq":4,"eventSeq":4,"price":100,"qty":3,"aggressorSide":"Buy"}",
        "{"type":"Trade","seq":5,"eventSeq":4,"price":101,"qty":1,"aggressorSide":"Buy"}",
        "{"type":"L2Update","seq":6,"eventSeq":4,"side":"Sell","price":100,"newTotalQty":0}",
        "{"type":"L2Update","seq":7,"eventSeq":4,"side":"Sell","price":101,"newTotalQty":1}",
        "{"type":"L2Update","seq":8,"eventSeq":5,"side":"Buy","price":99,"newTotalQty":0}",
      ]
    `);
  });
});

describe("a client that begins in the middle (D81)", () => {
  it("has the same book from there on as one that has seen everything, and the levels of a book are the ones of its orders (property)", () => {
    checkCommands(commandsArb(), (cmds) => {
      const middle = Math.floor(cmds.length / 2);
      const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
      cmds.slice(0, middle).forEach((c) => ex.submit(c));
      const client = new MarketDataClient();
      const feed = new FeedPublisher();
      let before = levelsOf(ex.current().book);
      client.beginWith(before);
      for (const c of cmds.slice(middle)) {
        const { event, outputs } = ex.submit(c);
        const after = levelsOf(ex.current().book);
        for (const m of feed.publish(event, outputs, before, after)) if (!client.apply(m).ok) throw new Error("a gap");
        before = after;
        const engine = JSON.stringify(aggregateL2(ex.current().book.snapshot()));
        if (JSON.stringify(after) !== engine) throw new Error(`the levels are ${JSON.stringify(after)}, and the orders give ${engine}`);
        if (JSON.stringify(client.book()) !== engine) throw new Error(`the client has ${JSON.stringify(client.book())}, and the engine ${engine}`);
      }
      let largest = 0;
      ex.current().book.eachRange((from, count) => (largest = Math.max(largest, from + count - 1)));
      expect(ex.current().book.largestId()).toBe(largest);
    });
  });

  it("keeps only as many of the last trades as it should", () => {
    const [all, few] = [new MarketDataClient(), new MarketDataClient(3)];
    const lengths: number[] = [];
    for (let seq = 1; seq <= 11; seq++) {
      for (const c of [all, few]) c.apply({ type: "Trade", seq, eventSeq: seq as SeqNo, price: 100 as Price, qty: seq as Qty, aggressorSide: "Buy" });
      lengths.push(few.trades.length);
      expect(few.trades).toEqual(all.trades.slice(-few.trades.length));
    }
    expect([lengths, all.trades.length]).toEqual([[1, 2, 3, 4, 5, 3, 4, 5, 3, 4, 5], 11]);
  });
});

describe("client rebuilds the book from the feed only (property)", () => {
  it("client L2 equals the engine book aggregated to L2 after every event", () => {
    checkCommands(commandsArb(), (cmds) => {
      const client = new MarketDataClient();
      runWithFeed(cmds, (msgs, ex, cmd) => {
        for (const m of msgs) {
          const r = client.apply(m);
          if (!r.ok) throw new Error(r.error);
        }
        const engineL2 = aggregateL2(ex.current().book.snapshot());
        if (JSON.stringify(client.book()) !== JSON.stringify(engineL2)) {
          throw new Error(`L2 mismatch after ${showCommand(cmd)}\nclient: ${JSON.stringify(client.book())}\nengine: ${JSON.stringify(engineL2)}`);
        }
      });
    });
  });

  it("the same for both feeds in markets with auctions, halts and mass cancels, where one event can empty many levels (D88)", () => {
    let largest = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
      const [l2, l3] = [new FeedPublisher(), new L3Publisher()];
      const [levels, orders] = [new MarketDataClient(), new L3Client()];
      for (const command of haltMix(seed, 200, seed > 20)) { // from there on also with disabled traders (D92)
        const before = ex.current().book.snapshot();
        const { event, outputs } = ex.submit(command);
        const after = ex.current().book.snapshot();
        for (const m of l2.publish(event, outputs, aggregateL2(before), aggregateL2(after))) expect(levels.apply(m).ok).toBe(true);
        for (const m of l3.publish(event, outputs, before, after)) orders.apply(m);
        expect([levels.book(), orders.book()], `haltMix(${seed}, 200), event ${event.seq}`).toEqual([aggregateL2(after), toL3Book(after)]);
        const last = outputs.at(-1);
        if (last?.type === "AllCancelled") largest = Math.max(largest, last.orders);
      }
    }
    expect(largest).toBeGreaterThan(8);
  });

  it("every Trade matches a Fill, and feed seq has no gaps", () => {
    checkCommands(commandsArb(), (cmds) => {
      let fills = 0;
      const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
      for (const c of cmds) fills += ex.submit(c).outputs.filter((o) => o.type === "Fill").length;
      const msgs = runWithFeed(cmds);
      expect(msgs.filter((m) => m.type === "Trade")).toHaveLength(fills);
      expect(msgs.map((m) => m.seq)).toEqual(msgs.map((_, i) => i + 1));
    });
  });
});

describe("gap detection", () => {
  it("a dropped message makes the client report the gap and go stale", () => {
    const msgs = runWithFeed([buy(1, 100, 1), buy(2, 99, 1), sell(3, 101, 1)]);
    const client = new MarketDataClient();
    expect(client.apply(msgs[0] as FeedMessage).ok).toBe(true);
    const r = client.apply(msgs[2] as FeedMessage); // msgs[1] lost
    expect(r).toEqual({ ok: false, error: "gap in feed: expected seq 2, got 3" });
    expect(client.isStale()).toBe(true);
    expect(client.apply(msgs[1] as FeedMessage).ok).toBe(false); // stays stale until resync
  });

  it("a duplicated message is also a gap", () => {
    const msgs = runWithFeed([buy(1, 100, 1), buy(2, 99, 1)]);
    const client = new MarketDataClient();
    client.apply(msgs[0] as FeedMessage);
    expect(client.apply(msgs[0] as FeedMessage)).toEqual({ ok: false, error: "gap in feed: expected seq 2, got 1" });
  });
});

describe("feed and client details (mutation-testing gaps)", () => {
  it("publish lists changed levels best -> worst even when the input order is mixed", () => {
    const p = (n: number) => n as Price;
    const before = { bids: [[p(99), 1]] as const, asks: [[p(103), 1]] as const };
    const after = {
      bids: [[p(101), 2], [p(99), 1], [p(97), 4], [p(100), 3]] as const,
      asks: [[p(105), 1], [p(102), 1], [p(104), 1]] as const,
    };
    const msgs = new FeedPublisher().publish({ seq: 1 as SeqNo, ts: 0, command: buy(1, 100, 1) }, [], before, after);
    expect(msgs.map((m) => (m.type === "L2Update" ? `${m.side} ${m.price}->${m.newTotalQty}` : m.type))).toEqual([
      "Buy 101->2", "Buy 100->3", "Buy 97->4", "Sell 102->1", "Sell 103->0", "Sell 104->1", "Sell 105->1",
    ]);
  });

  it("the client keeps every Trade in order", () => {
    const msgs = runWithFeed([sell(1, 100, 1), sell(2, 101, 1), marketBuy(3, 2)]);
    const client = new MarketDataClient();
    for (const m of msgs) client.apply(m);
    expect(client.trades.map((t) => [t.price, t.qty])).toEqual([[100, 1], [101, 1]]);
  });

  it("a fresh client is not stale; a stale client says why", () => {
    const msgs = runWithFeed([buy(1, 100, 1), buy(2, 99, 1), buy(3, 98, 1)]);
    const client = new MarketDataClient();
    expect(client.isStale()).toBe(false);
    client.apply(msgs[0] as FeedMessage);
    expect(client.isStale()).toBe(false);
    client.apply(msgs[2] as FeedMessage);
    expect(client.apply(msgs[1] as FeedMessage)).toEqual({ ok: false, error: "stale: gap in feed: expected seq 2, got 3" });
  });
});
