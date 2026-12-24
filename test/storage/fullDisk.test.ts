// A disk with too little room (D69): whatever fits is written, then the call fails, as a system does it. Nothing that was confirmed may be
// lost, wherever the space ends, also in the middle of a large snapshot.

import { describe, expect, it } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { replayEvents, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { randomCommands } from "../../src/sim/logText.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME, recover } from "../../src/storage/recovery.js";
import { readSnapshot, listSnapshots } from "../../src/storage/snapshot.js";
import type { SeqNo } from "../../src/domain/types.js";

const DIR = "data";

class SmallDisk extends MemoryFileSystem {
  constructor(public room: number) {
    super();
  }
  override append(path: string, data: string, at?: number): void {
    const fits = data.slice(0, this.room);
    super.append(path, fits, at);
    this.room -= fits.length;
    if (fits.length < data.length) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  }
  override copyEnd(from: string, start: number, to: string): void {
    const size = (this.read(from) as string).length - start;
    if (size > this.room) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    this.room -= size;
    super.copyEnd(from, start, to);
  }
}

describe("a full disk", () => {
  const commands = randomCommands(11, 60);
  const open = (fs: MemoryFileSystem) => DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "per-event" }, snapshotEvery: 10, snapshotGrowth: 0.5, largeSnapshots: 0 });
  const stateAfter = (n: number) => stateHash(replayEvents(commands.slice(0, n).map((command, i) => ({ seq: (i + 1) as SeqNo, ts: 0, command }))).state);

  it("stops the exchange, loses nothing that was confirmed, and with some room the market goes on", () => {
    const all = new SmallDisk(1e9);
    const whole = open(all);
    for (const c of commands) whole.submit(c);
    const needed = 1e9 - all.room;
    const stoppedAt = { log: 0, snapshot: 0 };
    let refused = 0;
    for (let room = 0; room < needed; room += 13) {
      const fs = new SmallDisk(room);
      const ex = open(fs);
      let confirmed = 0;
      expect(() => {
        for (const c of commands) {
          ex.submit(c);
          confirmed++;
        }
      }).toThrow("ENOSPC");
      expect(() => ex.submit(commands[0] as (typeof commands)[0])).toThrow("the exchange stopped after an error");
      stoppedAt[fs.list(DIR).some((f) => f.endsWith(".tmp")) ? "snapshot" : "log"]++;
      for (const name of listSnapshots(fs, DIR)) expect(readSnapshot(fs, `${DIR}/${name}`).ok).toBe(true); // a half one never has a real name

      // Without any room a start may fail, but then it changes nothing.
      const before = fs.read(`${DIR}/${LOG_NAME}`);
      try {
        expect(recover(fs, DIR).state.lastSeq).toBeGreaterThanOrEqual(confirmed);
      } catch (e) {
        expect(String(e)).toContain("ENOSPC");
        expect(fs.read(`${DIR}/${LOG_NAME}`)).toBe(before);
        refused++;
      }
      fs.room = 1e9;
      const again = open(fs);
      const n = again.current().lastSeq;
      expect(n - confirmed).toBeOneOf([0, 1]); // 1: it was on the disk, and then its snapshot had no room
      expect(stateHash(again.current())).toBe(stateAfter(n));
      for (const c of commands.slice(n)) again.submit(c);
      expect(stateHash(again.current())).toBe(stateAfter(60));
    }
    expect(Math.min(stoppedAt.log, stoppedAt.snapshot, refused)).toBeGreaterThan(20);
  });
});
