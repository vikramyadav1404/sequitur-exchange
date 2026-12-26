// One event can have more outputs than a function call can have arguments (D65, BUG_DIARY B22).

import { isMainThread } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { aggregateL2, FeedPublisher } from "../../src/marketdata/feed.js";
import { L3Publisher } from "../../src/marketdata/l3.js";
import { projectPositions } from "../../src/projection/positions.js";
import { renderBook } from "../../src/book/render.js";
import { replayEvents, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { LARGE_EVENTS } from "../../src/sim/largeEvents.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { encodeSnapshot } from "../../src/storage/snapshot.js";
import { initialState, stepInPlace } from "../../src/engine/engine.js";
import type { EngineCommand, Output, SeqNo, SequencedEvent } from "../../src/domain/types.js";

const N = 130_000;
const DIR = "data";
const events = (commands: readonly EngineCommand[]): SequencedEvent[] => commands.map((command, i) => ({ seq: (i + 1) as SeqNo, ts: i, command }));
const make = (name: string, n: number): SequencedEvent[] => events((LARGE_EVENTS[name] as (n: number) => EngineCommand[])(n));
const open = (fs: MemoryFileSystem) => DurableExchange.open(fs, DIR, new FakeClock(0, 1), { durability: { kind: "none" } });

/** What the last event of each list has to answer, written without the engine. */
const EXPECTED: Record<string, (n: number) => object[]> = {
  sweep: (n) => [{ type: "Accepted", orderId: n + 1 }, ...Array.from({ length: n }, (_, i) => ({ type: "Fill", makerId: i + 1, takerId: n + 1, price: 100, qty: 1 }))],
  selfMatch: (n) => [{ type: "Accepted", orderId: n + 1 }, ...Array.from({ length: n }, (_, i) => ({ type: "Cancelled", orderId: i + 1, remainingQty: 1, selfMatch: true }))],
  uncross: (n) => [
    { type: "Uncrossed", price: 100, volume: n },
    ...Array.from({ length: n }, (_, i) => ({ type: "Fill", makerId: 2 * i + 1, takerId: 2 * i + 2, price: 100, qty: 1, auction: true })),
    { type: "PhaseChanged", phase: "Closed" },
  ],
  // Order 1 sells from 2n, order 2 buys up to 6n. At every price between them one lot can trade; 4n is the reference price.
  prices: (n) => [{ type: "Uncrossed", price: 4 * n, volume: 1 }, { type: "Fill", makerId: 1, takerId: 2, price: 4 * n, qty: 1, auction: true }, { type: "PhaseChanged", phase: "Closed" }],
  // The buys have the even numbers and the sells the odd ones, and the lower the number the better the price.
  cancelEverybody: (n) => [
    ...Array.from({ length: Math.floor(n / 2) }, (_, i) => ({ type: "Cancelled", orderId: 2 * i + 2, remainingQty: 1 })),
    ...Array.from({ length: Math.ceil(n / 2) }, (_, i) => ({ type: "Cancelled", orderId: 2 * i + 1, remainingQty: 1 })),
    { type: "AllCancelled", orders: n },
  ],
  cancelMine: (n) => [...Array.from({ length: n }, (_, i) => ({ type: "Cancelled", orderId: 2 * i + 1, remainingQty: 1 })), { type: "AllCancelled", orders: n }],
  cancelApart: (n) => [...Array.from({ length: n }, (_, i) => ({ type: "Cancelled", orderId: 2 * (n - i) - 1, remainingQty: 1 })), { type: "AllCancelled", orders: n }],
};

// Only calculation, so the time says something about the computer and nothing about the program. A busy Windows laptop can need many times as long as Linux.
describe("events with very many outputs", { timeout: 600_000 }, () => {
  it("they are more than a call can have arguments, so a list of them must never be spread", () => {
    const list = new Array<number>(N).fill(0);
    if (isMainThread) expect(() => Math.max(...list)).toThrow(RangeError); // another thread has a stack of another size
    expect(Object.keys(LARGE_EVENTS)).toEqual(Object.keys(EXPECTED));
  });

  it.each(Object.keys(LARGE_EVENTS))("%s: every output is there, in order, and the size of the event does not change what it does", (name) => {
    for (const n of [1, 2, 10, 1_000, N]) {
      const r = replayEvents(make(name, n), { checkpointEvery: 10 * N });
      expect(r.outputs.at(-1), `n = ${n}`).toEqual((EXPECTED[name] as (n: number) => object[])(n));
    }
  });

  it.each(["sweep", "uncross", "cancelEverybody"])("%s: a market whose log has such an event opens again, as often as you like, and goes on", (name) => {
    const fs = new MemoryFileSystem();
    const list = make(name, N);
    const live = open(fs);
    let last: Output[] = [];
    for (const { command } of list) last = live.submit(command).outputs;
    expect(last.length).toBeGreaterThan(N);
    const state = encodeSnapshot(live.current());
    const log = fs.read(`${DIR}/log.ndjson`);
    for (let i = 0; i < 2; i++) expect(encodeSnapshot(open(fs).current())).toBe(state);
    expect(fs.read(`${DIR}/log.ndjson`)).toBe(log);
    const next = open(fs).submit({ type: "ConfigSet", config: {} });
    expect(next.event.seq).toBe(list.length + 1);
  });

  it("everything that is made from the outputs can take them, too: both feeds, the positions, the printed book", () => {
    const list = make("sweep", N);
    const l2 = new FeedPublisher();
    const l3 = new L3Publisher();
    let state = initialState();
    const all: Output[][] = [];
    for (const e of list.slice(0, -1)) {
      const r = stepInPlace(state, e);
      state = r.state;
      all.push(r.outputs);
    }
    const before = state.book.snapshot();
    const r = stepInPlace(state, list.at(-1) as SequencedEvent);
    const after = r.state.book.snapshot();
    expect(l2.publish(list.at(-1) as SequencedEvent, r.outputs, aggregateL2(before), aggregateL2(after))).toHaveLength(N + 1); // a trade for each, and the level is gone
    expect(l3.publish(list.at(-1) as SequencedEvent, r.outputs, before, after)).toHaveLength(2 * N); // a trade and a removed order for each
    expect(projectPositions(list, [...all, r.outputs]).find((p) => p.participant === "T")?.position).toBe(N);

    const wide = replayEvents(make("prices", N).slice(0, -1), { checkpointEvery: 10 * N }).state;
    expect(renderBook(wide.book.snapshot()).split("\n")).toHaveLength(N + 3); // one line for every price
  });

  it("the state after each of them is the one that the OCaml engine comes to", () => {
    const hashes = Object.keys(LARGE_EVENTS).map((name) => [name, stateHash(replayEvents(make(name, N), { checkpointEvery: 10 * N }).state)]);
    // Printed by ocaml/bin/replay.ml. `npm run ocaml:diff` compares all outputs, too.
    expect(Object.fromEntries(hashes)).toEqual({
      sweep: "b283ceeb24c068ea42190e26490819f4aa92a4e788ca89dd9e41151aae1d0ed5",
      selfMatch: "ecabf9687b8e01c16a8896e0578e296c0e5b1fd300aebf0d630c6c9cc9b29221",
      uncross: "5bf4c9fab93ef13d9168b4dcdc55e6761e9ae263013531154fccf31d290288b6",
      prices: "44f4cbb8494563970b4d949b97d60eb45a56263df3b63f6ad7a93d998c7994d3",
      cancelEverybody: "6d726bc313f7c104be7133fc73a024b4bb07374e5d2ef2ccbd8be42dde58cf93",
      cancelMine: "558c669fdcb2493bf79bbabf96ae1ae9b434d5aee9c992a00d0d9693bdaaeca7",
      cancelApart: "2775db23d8cd2d47fcd8a076b4c6aa9ecd9bd00a6561cc3aaf6cd6d7d2ead0ff",
    });
  });
});
