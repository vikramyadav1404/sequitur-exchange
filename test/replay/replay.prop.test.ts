import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { createEmptyLog, FileLogWriter, MemoryLogWriter, parseLog } from "../../src/log/eventLog.js";
import { canonicalState, firstMismatch, replay, replayEvents, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { checkCommands, commandsArb } from "../gen/commands.js";
import { buy, sell } from "../support/builders.js";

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
    expect(canonicalState(live.current())).toMatchInlineSnapshot(`"{"lastSeq":4,"bids":[[100,[[1,3,"P1"],[2,1,"P1"]]]],"asks":[[101,[[3,2,"P1"]]]],"usedIds":[1,2,3,4]}"`);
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
