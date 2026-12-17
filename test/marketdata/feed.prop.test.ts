import { describe, expect, it } from "vitest";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { MemoryLogWriter } from "../../src/log/eventLog.js";
import { MarketDataClient } from "../../src/marketdata/client.js";
import { aggregateL2, FeedPublisher, type FeedMessage } from "../../src/marketdata/feed.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import type { Command } from "../../src/domain/types.js";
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
