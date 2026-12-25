import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { createEmptyLog, FileLogWriter, MemoryLogWriter, parseLog } from "../../src/log/eventLog.js";
import { canonicalState, CheckpointTracker, firstMismatch, replay, replayEvents, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { checkCommands, commandsArb } from "../gen/commands.js";
import { amend, amendWhole, buy, sell } from "../support/builders.js";
import type { Command } from "../../src/domain/types.js";

const dir = mkdtempSync(join(tmpdir(), "seq-replay-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

describe("deterministic replay (property)", () => {
  it("live run -> log -> replay (3 times) gives the same final hash and every checkpoint", () => {
    checkCommands(commandsArb({}, 80), (cmds) => {
      const path = join(dir, `live-${n++}.ndjson`);
      createEmptyLog(path);
      const live = new LiveExchange(new FakeClock(), new FileLogWriter(path), 7);
      for (const c of cmds) live.submit(c);
      const liveHash = stateHash(live.current());

      for (let i = 0; i < 3; i++) {
        const r = replay(path, { checkpointEvery: 7 });
        expect(stateHash(r.state)).toBe(liveHash);
        expect(r.checkpoints).toEqual(live.checkpoints());
        expect(firstMismatch(live.checkpoints(), r.checkpoints)).toBeUndefined();
      }
    });
  });

  it("replay --until k equals the live state right after event k", () => {
    checkCommands(commandsArb({}, 40), (cmds) => {
      const log = new MemoryLogWriter();
      const live = new LiveExchange(new FakeClock(), log);
      const hashes: string[] = [];
      for (const c of cmds) {
        live.submit(c);
        hashes.push(stateHash(live.current()));
      }
      const events = parseLog(log.text());
      if (!events.ok) throw new Error(events.error.join("\n"));
      hashes.forEach((h, i) => expect(stateHash(replayEvents(events.value, { until: i + 1 }).state)).toBe(h));
    });
  });
});

describe("state hash", () => {
  it("canonical form is stable and readable", () => {
    const live = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    for (const c of [buy(1, 100, 5), buy(2, 100, 1), sell(3, 101, 2), sell(4, 100, 2)]) live.submit(c);
    expect(canonicalState(live.current())).toMatchInlineSnapshot(`"{"lastSeq":4,"bids":[[100,[[1,3,"P1"],[2,1,"P1"]]]],"asks":[[101,[[3,2,"P2"]]]],"usedIds":[1,2,3,4],"risk":{"config":[null,null,null,[]],"positions":[["P1",2],["P2",-2]],"lastTradePrice":100},"phase":["Continuous"]}"`);
  });

  it("has what the orders have filled from the first amend by a whole quantity on, and not before, so older logs keep their hashes (D87)", () => {
    const market = (...more: Command[]) => {
      const live = new LiveExchange(new FakeClock(), new MemoryLogWriter());
      for (const c of [sell(1, 101, 9), sell(2, 102, 5), buy(3, 101, 4), buy(4, 99, 5), buy(5, 100, 5), sell(6, 100, 2), ...more]) live.submit(c);
      return live.current();
    };
    const book = `"bids":[[100,[[5,3,"P1"]]],[99,[[4,5,"P1"]]]],"asks":[[101,[[1,5,"P2"]]],[102,[[2,5,"P2"]]]],"usedIds":[1,2,3,4,5,6],"risk":{"config":[null,null,null,[]],"positions":[["P1",6],["P2",-6]],"lastTradePrice":100},"phase":["Continuous"]`;
    // Orders 1 and 5 are partly filled. An older amend, a new price, and an amend by a whole quantity that is refused do not bring that into the text.
    expect(canonicalState(market())).toBe(`{"lastSeq":6,${book}}`);
    expect(canonicalState(market(amend(4, { qty: 5 }), amend(5, { price: 100 })))).toBe(`{"lastSeq":8,${book}}`);
    expect(canonicalState(market(amendWhole(6, 9)))).toBe(`{"lastSeq":7,${book}}`);
    // One that is accepted does, for all orders, in the order of the book; and it stays so.
    expect(canonicalState(market(amendWhole(4, 5)))).toBe(`{"lastSeq":7,${book},"filled":[[5,2],[1,4]]}`);
    expect(canonicalState(market(amendWhole(4, 5), amend(4, { qty: 5 })))).toBe(`{"lastSeq":8,${book},"filled":[[5,2],[1,4]]}`);
    // An amend that ends its order is no refusal.
    expect(canonicalState(market(amendWhole(5, 1), amendWhole(1, 4)))).toContain(`"phase":["Continuous"],"filled":[]}`);
  });

  it("changes when anything in the state changes", () => {
    const a = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    const b = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    a.submit(buy(1, 100, 5));
    b.submit(buy(1, 100, 4));
    expect(stateHash(a.current())).not.toBe(stateHash(b.current()));
  });

  it("reports the first mismatching checkpoint", () => {
    const exp = [{ seq: 7 as never, stateHash: "aa" }, { seq: 14 as never, stateHash: "bb" }];
    expect(firstMismatch(exp, [{ seq: 7 as never, stateHash: "aa" }, { seq: 14 as never, stateHash: "cc" }])).toContain("seq 14: hash mismatch");
    expect(firstMismatch(exp, [{ seq: 7 as never, stateHash: "aa" }])).toContain("seq 14: no checkpoint");
  });
});

describe("replay details (mutation-testing gaps)", () => {
  it("replay outputs equal the live outputs, event by event (property)", () => {
    checkCommands(commandsArb({}, 40), (cmds) => {
      const log = new MemoryLogWriter();
      const live = new LiveExchange(new FakeClock(), log);
      const liveOutputs = cmds.map((c) => live.submit(c).outputs);
      const events = parseLog(log.text());
      if (!events.ok) throw new Error(events.error.join("\n"));
      expect(replayEvents(events.value).outputs).toEqual(liveOutputs);
    });
  });

  it("checkpoints are taken exactly at multiples of N", () => {
    const r = replay("examples/sample.ndjson", { checkpointEvery: 40 });
    expect(r.checkpoints.map((c) => c.seq)).toEqual([40, 80, 120, 160, 200]);
    expect(replay("examples/sample.ndjson", { checkpointEvery: 1000 }).checkpoints).toEqual([]);
  });

  it("checkpoint interval must be a positive integer", () => {
    for (const bad of [0, -1, 1.5]) expect(() => new CheckpointTracker(bad)).toThrow(`checkpoint interval must be a positive integer, got ${bad}`);
    expect(() => new CheckpointTracker(1)).not.toThrow();
  });

  it("replay of a bad log throws with the line numbers", () => {
    const path = join(dir, "bad.ndjson");
    writeFileSync(path, '{"seq":1,"ts":0,"command":{"type":"Cancel","orderId":1}}\nnope\n[]\n', "utf8");
    expect(() => replay(path)).toThrow(`bad log ${path}:\nline 2: not valid JSON\nline 3: record is not an object`);
  });

  it("usedIds in the hash are sorted even when ids arrive out of order", () => {
    const live = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    for (const c of [buy(5, 90, 1), buy(2, 91, 1), sell(9, 120, 1), buy(3, 92, 1)]) live.submit(c);
    expect(JSON.parse(canonicalState(live.current())).usedIds).toEqual([2, 3, 5, 9]);
  });
});
