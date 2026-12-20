// Expect-style stories for the whole pipeline: sequencer -> log -> engine -> feed -> client,
// plus replay from the log. Each story prints events, outputs, feed messages and a hash prefix.

import { describe, expect, it } from "vitest";
import { initialState, SequenceError, stepInPlace } from "../../src/engine/engine.js";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { encodeEventV2, MemoryLogWriter, parseEventLine, parseLog } from "../../src/log/eventLog.js";
import { MarketDataClient } from "../../src/marketdata/client.js";
import { aggregateL2, FeedPublisher } from "../../src/marketdata/feed.js";
import { replayEvents, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import type { Command, SeqNo } from "../../src/domain/types.js";
import { amend, buy, cancel, iocSell, marketBuy, sell } from "../support/builders.js";
import { showCmd, showFeed, showOut } from "../support/story.js";

/** Run commands live and print: event line, outputs, feed messages; then the final hash prefix
 *  and whether a replay of the written log reaches the same hash. */
function pipelineStory(cmds: readonly Command[]): string {
  const log = new MemoryLogWriter();
  const ex = new LiveExchange(new FakeClock(1000, 10), log);
  const feed = new FeedPublisher();
  const client = new MarketDataClient();
  const lines: string[] = [];
  for (const c of cmds) {
    const before = aggregateL2(ex.current().book.snapshot());
    const { event, outputs } = ex.submit(c);
    lines.push(`e${event.seq} t=${event.ts} ${showCmd(c)}`);
    for (const o of outputs) lines.push(`   ${showOut(o)}`);
    for (const m of feed.publish(event, outputs, before, aggregateL2(ex.current().book.snapshot()))) {
      const r = client.apply(m);
      lines.push(`   ${showFeed(m)}${r.ok ? "" : ` !! ${r.error}`}`);
    }
  }
  const live = stateHash(ex.current());
  const events = parseLog(log.text());
  if (!events.ok) throw new Error(events.error.join("\n"));
  const replayed = stateHash(replayEvents(events.value).state);
  lines.push(`client L2: ${JSON.stringify(client.book())}`);
  lines.push(`hash ${live.slice(0, 12)}… replay ${replayed === live ? "matches" : `DIFFERS (${replayed.slice(0, 12)}…)`}`);
  return lines.join("\n");
}

describe("pipeline stories", () => {
  it("P1. rest, sweep with a market order, cancel: events, feed and replay hash", () => {
    expect(pipelineStory([sell(1, 101, 2), sell(2, 100, 3), buy(3, 99, 1), marketBuy(4, 4), cancel(3)])).toMatchInlineSnapshot(`
      "e1 t=1000 sell #1 2@101
         Accepted #1
         f1 e1 L2 Sell 101 -> 2
      e2 t=1010 sell #2 3@100
         Accepted #2
         f2 e2 L2 Sell 100 -> 3
      e3 t=1020 buy #3 1@99
         Accepted #3
         f3 e3 L2 Buy 99 -> 1
      e4 t=1030 market buy #4 4
         Accepted #4
         Fill #2 <- #4 3@100
         Fill #1 <- #4 1@101
         f4 e4 Trade 3@100 aggressor=Buy
         f5 e4 Trade 1@101 aggressor=Buy
         f6 e4 L2 Sell 100 -> 0
         f7 e4 L2 Sell 101 -> 1
      e5 t=1040 cancel #3
         Cancelled #3 (1 left)
         f8 e5 L2 Buy 99 -> 0
      client L2: {"bids":[],"asks":[[101,1]]}
      hash 796be0c9cbf1… replay matches"
    `);
  });

  it("P2. rejected commands get a seq but publish nothing on the feed", () => {
    expect(pipelineStory([buy(1, 100, 1), buy(1, 100, 1), cancel(9), iocSell(2, 101, 1)])).toMatchInlineSnapshot(`
      "e1 t=1000 buy #1 1@100
         Accepted #1
         f1 e1 L2 Buy 100 -> 1
      e2 t=1010 buy #1 1@100
         Rejected #1 (duplicate orderId)
      e3 t=1020 cancel #9
         Rejected #9 (unknown orderId)
      e4 t=1030 ioc sell #2 1@101
         Accepted #2
         Cancelled #2 (1 left)
      client L2: {"bids":[[100,1]],"asks":[]}
      hash abeee7bf072c… replay matches"
    `);
  });

  it("P3. a partial fill publishes one Trade and the changed level totals", () => {
    expect(pipelineStory([buy(1, 100, 5, "alice"), buy(2, 100, 2, "bob"), sell(3, 100, 6, "carol")])).toMatchInlineSnapshot(`
      "e1 t=1000 buy #1 5@100 [alice]
         Accepted #1
         f1 e1 L2 Buy 100 -> 5
      e2 t=1010 buy #2 2@100 [bob]
         Accepted #2
         f2 e2 L2 Buy 100 -> 7
      e3 t=1020 sell #3 6@100 [carol]
         Accepted #3
         Fill #1 <- #3 5@100
         Fill #2 <- #3 1@100
         f3 e3 Trade 5@100 aggressor=Sell
         f4 e3 Trade 1@100 aggressor=Sell
         f5 e3 L2 Buy 100 -> 1
      client L2: {"bids":[[100,1]],"asks":[]}
      hash 801b9f5b4687… replay matches"
    `);
  });
});

describe("pipeline stories - amend and self-match prevention", () => {
  it("P4. an amend that crosses publishes Trades with the amended order's side; STP cancels move L2", () => {
    expect(pipelineStory([sell(1, 101, 2, "bob"), sell(2, 101, 1, "alice"), buy(3, 99, 4, "alice"), amend(3, { price: 101 }), amend(3, { qty: 1 })])).toMatchInlineSnapshot(`
      "e1 t=1000 sell #1 2@101 [bob]
         Accepted #1
         f1 e1 L2 Sell 101 -> 2
      e2 t=1010 sell #2 1@101 [alice]
         Accepted #2
         f2 e2 L2 Sell 101 -> 3
      e3 t=1020 buy #3 4@99 [alice]
         Accepted #3
         f3 e3 L2 Buy 99 -> 4
      e4 t=1030 amend #3 price=101
         Amended #3 -> 4@101
         Fill #1 <- #3 2@101
         Cancelled #2 (1 left) [self-match]
         f4 e4 Trade 2@101 aggressor=Buy
         f5 e4 L2 Buy 101 -> 2
         f6 e4 L2 Buy 99 -> 0
         f7 e4 L2 Sell 101 -> 0
      e5 t=1040 amend #3 qty=1
         Amended #3 -> 1@101
         f8 e5 L2 Buy 101 -> 1
      client L2: {"bids":[[101,1]],"asks":[]}
      hash e167057db9cc… replay matches"
    `);
  });
});

describe("log and engine stories", () => {
  it("L1. a v1 log line is read as a legacy-participant order, and written back as v2", () => {
    const line = '{"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"side":"Buy","price":104,"qty":7}}';
    const r = parseEventLine(line);
    if (!r.ok) throw new Error(r.error);
    expect([`read:    ${JSON.stringify(r.value)}`, `written: ${encodeEventV2(r.value)}`].join("\n")).toMatchInlineSnapshot(`
      "read:    {"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"participant":"legacy","side":"Buy","price":104,"qty":7}}
      written: {"v":2,"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"participant":"legacy","side":"Buy","price":104,"qty":7}}"
    `);
  });

  it("L2. the engine throws SequenceError on a gap and keeps its state", () => {
    let s = initialState();
    s = stepInPlace(s, { seq: 1 as SeqNo, ts: 0, command: buy(1, 100, 1) }).state;
    const before = stateHash(s);
    let msg = "no error";
    try {
      stepInPlace(s, { seq: 3 as SeqNo, ts: 0, command: buy(2, 100, 1) });
    } catch (e) {
      msg = e instanceof SequenceError ? `${e.name}: ${e.message} (expected=${e.expected}, got=${e.got})` : String(e);
    }
    expect([msg, `lastSeq still ${s.lastSeq}, hash unchanged: ${stateHash(s) === before}`].join("\n")).toMatchInlineSnapshot(`
      "SequenceError: sequence error: expected seq 2, got 3 (expected=2, got=3)
      lastSeq still 1, hash unchanged: true"
    `);
  });
});
