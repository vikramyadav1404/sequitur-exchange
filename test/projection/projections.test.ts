// Positions/PnL projection (D35) and the L3 feed (D36).

import { describe, expect, it } from "vitest";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { MemoryLogWriter, parseLog } from "../../src/log/eventLog.js";
import { aggregateL2, FeedPublisher } from "../../src/marketdata/feed.js";
import { MarketDataClient } from "../../src/marketdata/client.js";
import { L3Client, L3Publisher, toL3Book, type L3Message } from "../../src/marketdata/l3.js";
import { PositionProjection, projectPositions, showPosition } from "../../src/projection/positions.js";
import { replayEvents } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import type { EngineCommand, Output, SequencedEvent } from "../../src/domain/types.js";
import { checkCommands, commandsArb, engineCommandsArb, showCommand } from "../gen/commands.js";
import { amend, buy, cancel, marketBuy, sell, withStp } from "../support/builders.js";

/** Run commands live; return events, outputs, and the L3 messages per event. */
function runAll(cmds: readonly EngineCommand[]) {
  const log = new MemoryLogWriter();
  const ex = new LiveExchange(new FakeClock(), log);
  const l3 = new L3Publisher();
  const events: SequencedEvent[] = [];
  const outputs: Output[][] = [];
  const l3msgs: L3Message[][] = [];
  for (const c of cmds) {
    const before = ex.current().book.snapshot();
    const { event, outputs: out } = ex.submit(c);
    events.push(event);
    outputs.push(out);
    l3msgs.push(l3.publish(event, out, before, ex.current().book.snapshot()));
  }
  return { ex, log, events, outputs, l3msgs };
}

const positions = (cmds: readonly EngineCommand[]) => {
  const r = runAll(cmds);
  return projectPositions(r.events, r.outputs).map(showPosition);
};

describe("positions projection (D35)", () => {
  it("averages the entry of open lots as an exact fraction", () => {
    expect(positions([sell(1, 100, 1, "bob"), sell(2, 101, 2, "bob"), marketBuy(3, 3, "alice")])).toEqual([
      "alice: +3 @ 302/3, realised 0",
      "bob: -3 @ 302/3, realised 0",
    ]);
  });

  it("closes FIFO lots and realises integer PnL", () => {
    // alice buys 2 @100 then 2 @104, then sells 3 @110: closes 2 @100 (+20) and 1 @104 (+6) = +26; 1 left @104.
    expect(
      positions([sell(1, 100, 2, "bob"), buy(2, 100, 2, "alice"), sell(3, 104, 2, "bob"), buy(4, 104, 2, "alice"), buy(5, 110, 3, "carol"), sell(6, 110, 3, "alice")]),
    ).toEqual(["alice: +1 @ 104, realised 26", "bob: -4 @ 102, realised 0", "carol: +3 @ 110, realised 0"]);
  });

  it("is exact also where a price times lots is above 2^53 (B30)", () => {
    const [low, high, lots] = [1, 94_906_268, 94_906_267];
    // The profit is an odd number above 2^53, so no JavaScript number holds it. The average of the last order is not a whole number.
    expect(positions([sell(1, low, lots, "bob"), buy(2, low, lots, "alice"), buy(3, high, lots, "bob"), sell(4, high, lots, "alice")])).toEqual([
      "alice: 0 flat, realised 9007199515875289",
      "bob: 0 flat, realised -9007199515875289",
    ]);
    const largest = Number.MAX_SAFE_INTEGER;
    expect(positions([sell(1, largest, 1, "bob"), sell(2, largest - 1, 1, "bob"), marketBuy(3, 2, "alice")])[0]).toBe("alice: +2 @ 18014398509481981/2, realised 0");
  });

  it("flips from long to short through zero", () => {
    expect(positions([sell(1, 100, 1, "bob"), buy(2, 100, 1, "alice"), buy(3, 95, 3, "bob"), sell(4, 95, 3, "alice")])).toEqual([
      "alice: -2 @ 95, realised -5",
      "bob: +2 @ 95, realised 5",
    ]);
  });

  it("a rejected duplicate id does not change who owns that id; an amend that trades counts for the amended order's owner", () => {
    expect(positions([sell(1, 100, 1, "bob"), buy(1, 100, 1, "alice"), buy(2, 100, 1, "carol"), buy(3, 98, 2, "dave"), sell(4, 99, 1, "erin"), amend(3, { price: 99 })])).toEqual([
      "bob: -1 @ 100, realised 0",
      "carol: +1 @ 100, realised 0",
      "dave: +1 @ 99, realised 0",
      "erin: -1 @ 99, realised 0",
    ]);
  });

  it("rows are sorted by participant whatever order they first traded in", () => {
    expect(positions([sell(1, 100, 1, "zoe"), buy(2, 100, 1, "yan"), sell(3, 100, 1, "xia"), buy(4, 100, 1, "wil")]).map((x) => x.split(":")[0])).toEqual(["wil", "xia", "yan", "zoe"]);
  });

  it("legacy orders trade with each other, so their position stays flat", () => {
    const events = parseLog(
      ['{"seq":1,"ts":0,"command":{"type":"NewLimit","orderId":1,"side":"Sell","price":100,"qty":2}}', '{"seq":2,"ts":0,"command":{"type":"NewMarket","orderId":2,"side":"Buy","qty":2}}'].join("\n"),
    );
    if (!events.ok) throw new Error(events.error.join("\n"));
    expect(projectPositions(events.value, replayEvents(events.value).outputs).map(showPosition)).toEqual(["legacy: 0 flat, realised 0"]);
  });
});

describe("positions projection (properties)", () => {
  it("the sum of all positions is always zero", () => {
    checkCommands(engineCommandsArb(), (cmds) => {
      const r = runAll(cmds);
      const p = new PositionProjection();
      r.events.forEach((e, i) => {
        p.apply(e, r.outputs[i] ?? []);
        const rows = p.report();
        const sum = rows.reduce((n, x) => n + x.position, 0);
        if (sum !== 0) throw new Error(`positions sum to ${sum} after ${showCommand(e.command)}`);
      });
    });
  });

  it("replay gives the same positions every time, and they match the risk gate's positions", () => {
    checkCommands(engineCommandsArb(50, true), (cmds) => {
      const r = runAll(cmds);
      const events = parseLog(r.log.text());
      if (!events.ok) throw new Error(events.error.join("\n"));
      const live = projectPositions(r.events, r.outputs);
      for (let i = 0; i < 2; i++) expect(projectPositions(events.value, replayEvents(events.value).outputs)).toEqual(live);
      const risk = [...r.ex.current().risk.positions.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
      expect(live.filter((x) => x.position !== 0).map((x) => [x.participant, x.position])).toEqual(risk);
    });
  });
});

describe("L3 feed (D36)", () => {
  it("example: add, partial fill (reduce), amend to a new price (remove + add), cancel", () => {
    const r = runAll([sell(1, 101, 5, "bob"), buy(2, 99, 3, "alice"), marketBuy(3, 2, "carol"), amend(1, { price: 102 }), amend(1, { qty: 1 }), cancel(2)]);
    expect(r.l3msgs.flat().map((m) => JSON.stringify(m))).toMatchInlineSnapshot(`
      [
        "{"type":"OrderAdded","seq":1,"eventSeq":1,"orderId":1,"side":"Sell","price":101,"qty":5}",
        "{"type":"OrderAdded","seq":2,"eventSeq":2,"orderId":2,"side":"Buy","price":99,"qty":3}",
        "{"type":"Trade","seq":3,"eventSeq":3,"makerId":1,"price":101,"qty":2,"aggressorSide":"Buy"}",
        "{"type":"OrderReduced","seq":4,"eventSeq":3,"orderId":1,"qty":3}",
        "{"type":"OrderRemoved","seq":5,"eventSeq":4,"orderId":1}",
        "{"type":"OrderAdded","seq":6,"eventSeq":4,"orderId":1,"side":"Sell","price":102,"qty":3}",
        "{"type":"OrderReduced","seq":7,"eventSeq":5,"orderId":1,"qty":1}",
        "{"type":"OrderRemoved","seq":8,"eventSeq":6,"orderId":2}",
      ]
    `);
  });

  it("L3 client book equals the engine book (ids, FIFO, qty) after every event; its L2 equals the L2 client's", () => {
    checkCommands(commandsArb({}, 80), (cmds) => {
      const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
      const l3 = new L3Publisher();
      const l2 = new FeedPublisher();
      const c3 = new L3Client();
      const c2 = new MarketDataClient();
      for (const c of cmds) {
        const before = ex.current().book.snapshot();
        const { event, outputs } = ex.submit(c);
        const after = ex.current().book.snapshot();
        for (const m of l3.publish(event, outputs, before, after)) {
          const res = c3.apply(m);
          if (!res.ok) throw new Error(res.error);
        }
        for (const m of l2.publish(event, outputs, aggregateL2(before), aggregateL2(after))) c2.apply(m);
        if (JSON.stringify(c3.book()) !== JSON.stringify(toL3Book(after))) {
          throw new Error(`L3 mismatch after ${showCommand(c)}\nclient: ${JSON.stringify(c3.book())}\nengine: ${JSON.stringify(toL3Book(after))}`);
        }
        expect(c3.l2()).toEqual(c2.book());
      }
    });
  });

  it("L3 seq has no gaps; every Trade matches a Fill; a gap makes the client stale", () => {
    checkCommands(commandsArb(), (cmds) => {
      const r = runAll(cmds);
      const all = r.l3msgs.flat();
      expect(all.map((m) => m.seq)).toEqual(all.map((_, i) => i + 1));
      expect(all.filter((m) => m.type === "Trade")).toHaveLength(r.outputs.flat().filter((o) => o.type === "Fill").length);
    });
    const r = runAll([buy(1, 100, 1), buy(2, 99, 1), buy(3, 98, 1)]);
    const msgs = r.l3msgs.flat();
    const c = new L3Client();
    expect(c.isStale()).toBe(false);
    c.apply(msgs[0] as L3Message);
    expect(c.apply(msgs[2] as L3Message)).toEqual({ ok: false, error: "gap in L3 feed: expected seq 2, got 3" });
    expect(c.apply(msgs[1] as L3Message)).toEqual({ ok: false, error: "stale: gap in L3 feed: expected seq 2, got 3" });
    expect(c.isStale()).toBe(true);
  });

  it("the L3 client keeps every Trade with its maker id", () => {
    const r = runAll([sell(1, 100, 1), sell(2, 101, 1), marketBuy(3, 2)]);
    const c = new L3Client();
    for (const m of r.l3msgs.flat()) c.apply(m);
    expect(c.trades.map((t) => [t.makerId, t.price, t.qty, t.aggressorSide])).toEqual([[1, 100, 1, "Buy"], [2, 101, 1, "Buy"]]);
  });

  it("a DecrementAndCancel reduction is an OrderReduced; an STP cancel is an OrderRemoved", () => {
    const r = runAll([sell(1, 100, 5, "alice"), sell(2, 100, 1, "bob"), withStp(buy(3, 100, 2, "alice"), "DecrementAndCancel"), buy(4, 100, 1, "alice")]);
    expect(r.l3msgs.slice(2).flat().map((m) => JSON.stringify(m))).toMatchInlineSnapshot(`
      [
        "{"type":"OrderReduced","seq":3,"eventSeq":3,"orderId":1,"qty":3}",
        "{"type":"Trade","seq":4,"eventSeq":4,"makerId":2,"price":100,"qty":1,"aggressorSide":"Buy"}",
        "{"type":"OrderRemoved","seq":5,"eventSeq":4,"orderId":1}",
        "{"type":"OrderRemoved","seq":6,"eventSeq":4,"orderId":2}",
      ]
    `);
  });
});
