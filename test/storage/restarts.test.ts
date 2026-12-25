// One market that is never stopped, and the same commands in a market that is closed and opened again all the time, with and without
// snapshots. Traders must not be able to tell them apart. The commands are the mix with lowered limits and whole trading days (D71).

import { describe, expect, it } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { initialState, stepInPlace } from "../../src/engine/engine.js";
import { canonicalState, replayEvents, stateHash } from "../../src/replay/replay.js";
import { scanLog } from "../../src/log/eventLog.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { marketMix } from "../../src/sim/marketMix.js";
import { Rand } from "../../src/sim/rand.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME, recover } from "../../src/storage/recovery.js";
import { listSnapshots } from "../../src/storage/snapshot.js";
import type { SeqNo } from "../../src/domain/types.js";

const LOGS = Number(process.env["MODEL_LOGS"] ?? 60);
const EVENTS = 200;
const DIR = "data";

describe("restarts", { timeout: 3_600_000 }, () => {
  it.each([
    ["change no answer and no state, whenever they come and whatever the newest snapshot is", marketMix],
    ["the same in a market where orders are changed while they are filled (D87)", amendMix],
    ["the same in a market that is halted in every phase, and where orders are cancelled all at once (D88)", haltMix],
    ["the same in a market in which traders are disabled and come back (D92)", (seed: number, n: number) => haltMix(seed, n, true)],
  ] as const)("%s", (_name, make) => {
    const from = new Set<string>();
    for (let seed = 1; seed <= LOGS; seed++) {
      const commands = make(seed, EVENTS);
      const rand = new Rand(seed);
      const large = rand.pick([1, 1 << 16]); // both ways to write a snapshot
      const fs = new MemoryFileSystem();
      const open = () => DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" }, largeSnapshots: large });
      let ex = open();
      let state = initialState();
      commands.forEach((command, i) => {
        const wanted = stepInPlace(state, { seq: (i + 1) as SeqNo, ts: 0, command });
        state = wanted.state;
        expect(ex.submit(command).outputs, `${make.name}(${seed}, ${EVENTS}), event ${i + 1}`).toEqual(wanted.outputs);
        if (rand.chance(8)) ex.snapshot();
        if (!rand.chance(10)) return;
        if (rand.chance(25)) for (const name of listSnapshots(fs, DIR).slice(0, 1)) fs.remove(`${DIR}/${name}`); // the newest one is gone
        ex = open();
        from.add(ex.recovered.from === "empty" ? "empty" : "snapshot");
        expect(ex.recovered.skippedSnapshots, `${make.name}(${seed}, ${EVENTS}), opened again after event ${i + 1}`).toEqual([]); // each one that was written is good
        expect(stateHash(ex.current()), `${make.name}(${seed}, ${EVENTS}), opened again after event ${i + 1}`).toBe(stateHash(state));
      });
      // The log alone gives the same as the newest snapshot and what comes after it, as often as it is read.
      const text = fs.read(`${DIR}/${LOG_NAME}`) ?? "";
      const replayed = [1, 2].map(() => canonicalState(replayEvents(scanLog(text).events).state));
      expect(new Set([...replayed, canonicalState(recover(fs, DIR).state)])).toEqual(new Set([canonicalState(state)]));
    }
    expect(from).toEqual(new Set(["empty", "snapshot"]));
  });
});
