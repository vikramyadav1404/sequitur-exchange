// Recovery goes through the log once, piece by piece, and the engine follows (D66).

import { describe, expect, it, vi } from "vitest";
import { OrderBook } from "../../src/book/orderBook.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { encodeEvent, scanLog } from "../../src/log/eventLog.js";
import { replayEvents, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { MemoryFileSystem, type OpenFile } from "../../src/storage/fs.js";
import { PIECE } from "../../src/storage/logFile.js";
import { DamagedLogError, EngineError, LOG_NAME, recover, UnknownRecordError } from "../../src/storage/recovery.js";
import { encodeSnapshot, snapshotName, writeSnapshot } from "../../src/storage/snapshot.js";
import type { SeqNo, SequencedEvent } from "../../src/domain/types.js";
import { crc32 } from "../../src/log/crc32.js";
import { randomCommands } from "../../src/sim/logText.js";
import { buy, cancel } from "../support/builders.js";

const DIR = "data";
const LOG = `${DIR}/${LOG_NAME}`;

/** A file system that counts how often the log is opened, and how much of it is asked for at once. */
class Watched extends MemoryFileSystem {
  opened = 0;
  most = 0;
  override reading<T>(path: string, work: (file: OpenFile) => T): T | undefined {
    if (path !== LOG) return super.reading(path, work);
    this.opened++;
    return super.reading(path, (file) =>
      work({ size: file.size, read: (from, to) => ((this.most = Math.max(this.most, Math.min(to, file.size) - from)), file.read(from, to)) }),
    );
  }
}

/** With a position limit that comes later than the first event, a snapshot has to be compared with the log (D70). `late` keeps these limits. */
function market(n: number, snapshotEvery?: number, seed = 5, late = false): Watched {
  const fs = new Watched();
  const ex = DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" }, ...(snapshotEvery === undefined ? {} : { snapshotEvery }) });
  for (const c of randomCommands(seed, n)) {
    if (c.type !== "ConfigSet" || late) ex.submit(c);
    else ex.submit({ type: "ConfigSet", config: Object.fromEntries(Object.entries(c.config).filter(([name]) => name !== "maxAbsPosition")) });
  }
  fs.opened = fs.most = 0;
  return fs;
}
const read = (fs: MemoryFileSystem) => fs.read(LOG) as string;
const contents = (fs: MemoryFileSystem) => fs.list(DIR).map((name) => [name, fs.read(`${DIR}/${name}`)]);

describe("one pass", () => {
  it("is enough with a good snapshot or without one, and never asks for more than one piece", () => {
    for (const every of [undefined, 1_000]) {
      const fs = market(9_000, every);
      expect(read(fs).length).toBeGreaterThan(PIECE);
      const want = replayEvents(scanLog(read(fs)).events, { checkpointEvery: 100_000 }).state;
      const r = recover(fs, DIR);
      expect([fs.opened, fs.most]).toEqual([1, PIECE]);
      expect(encodeSnapshot(r.state)).toBe(encodeSnapshot(want));
      expect([r.from, r.replayed]).toEqual(every === undefined ? ["empty", 9_000] : [snapshotName(9_000), 0]);
      expect(r.logEnd.length).toBe(read(fs).length);
    }
  });

  it("and a second one, with the engine from the first event on, if a position limit came after the first event (D70)", () => {
    const fs = market(9_000, 1_000, 5, true);
    expect(read(fs)).toMatch(/"seq":\d\d+,"ts":\d+,"command":\{"type":"ConfigSet","config":\{[^}]*"maxAbsPosition"/);
    // The newest snapshot says that it was made by the rules of today (D73), so one reading is enough.
    const r = recover(fs, DIR);
    expect([fs.opened, fs.most, r.from, r.replayed, r.skippedSnapshots, r.compared]).toEqual([1, PIECE, snapshotName(9_000), 0, [], false]);
    // A version before that did not write it.
    writeSnapshot(fs, DIR, r.state, r.logEnd.sum);
    fs.opened = 0;
    const again = recover(fs, DIR);
    expect([fs.opened, fs.most, again.from, again.replayed, again.skippedSnapshots, again.compared]).toEqual([2, PIECE, snapshotName(9_000), 0, [], true]);
    for (const { state } of [r, again]) expect(encodeSnapshot(state)).toBe(encodeSnapshot(replayEvents(r.events, { checkpointEvery: 100_000 }).state));
  });

  it("gives every good event once and in order, with its line, also if a second one is needed", () => {
    const fs = market(40, 10);
    const other = market(40, 10, 6);
    fs.create(`${DIR}/${snapshotName(40)}`); // the newest one is from another market
    fs.append(`${DIR}/${snapshotName(40)}`, other.read(`${DIR}/${snapshotName(40)}`) as string);
    fs.opened = 0;
    const seen: SequencedEvent[] = [];
    const lines: string[] = [];
    const r = recover(fs, DIR, { each: (event, line) => void (seen.push(event), lines.push(line)) });
    expect(fs.opened).toBe(2);
    expect(lines.map((l) => `${l}\n`).join("")).toBe(read(fs));
    expect(seen).toEqual(scanLog(read(fs)).events);
    expect(r.events).toEqual(seen);
    expect([r.from, r.replayed]).toEqual([snapshotName(30), 10]);
    expect(r.skippedSnapshots).toEqual([`${snapshotName(40)}: it was made from another log than the one next to it`]);
    expect(stateHash(r.state)).toBe(stateHash(replayEvents(seen).state));
  });

  it("with snapshots of which none fits, the second one begins with the first event", () => {
    const fs = market(30, 10);
    const other = market(30, 10, 6);
    for (const n of [10, 20, 30]) {
      fs.create(`${DIR}/${snapshotName(n)}`);
      fs.append(`${DIR}/${snapshotName(n)}`, other.read(`${DIR}/${snapshotName(n)}`) as string);
    }
    const r = recover(fs, DIR);
    expect([r.from, r.replayed, r.skippedSnapshots.length]).toEqual(["empty", 30, 3]);
    expect(encodeSnapshot(r.state)).toBe(encodeSnapshot(replayEvents(r.events).state));
  });

  it("in a second one also a snapshot of an older version counts, if the log gives the same state", () => {
    const fs = market(40);
    const events = scanLog(read(fs)).events;
    const other = market(40, 10, 6);
    const put = (n: number, text: string) => (fs.create(`${DIR}/${snapshotName(n)}`), fs.append(`${DIR}/${snapshotName(n)}`, text));
    put(40, other.read(`${DIR}/${snapshotName(40)}`) as string); // of another market
    put(30, encodeSnapshot(replayEvents(events.slice(0, 29)).state).replace('"lastSeq":29', '"lastSeq":30')); // damaged
    put(20, encodeSnapshot(replayEvents(events.slice(0, 20)).state)); // written before snapshots named their log
    expect(recover(fs, DIR)).toMatchObject({ from: snapshotName(20), replayed: 20 });
  });

  it("a log that another program writes to in the meantime is noticed, and not cut", () => {
    /** The log grows as soon as it has been read `times` times. */
    const growing = (fs: Watched, times: number, more: string) => {
      const reading = fs.reading.bind(fs);
      let n = 0;
      fs.reading = <T>(path: string, work: (file: OpenFile) => T): T | undefined => {
        const result = reading(path, work);
        if (path === LOG && ++n === times) fs.append(LOG, more);
        return result;
      };
    };
    // Before the second pass: the engine would follow another log than the one that was checked.
    const two = market(40, 10);
    const other = market(40, 10, 6);
    two.create(`${DIR}/${snapshotName(40)}`);
    two.append(`${DIR}/${snapshotName(40)}`, other.read(`${DIR}/${snapshotName(40)}`) as string);
    growing(two, 1, `${encodeEvent({ seq: 41 as SeqNo, ts: 0, command: buy(9_999, 1, 1) })}\n`);
    expect(() => recover(two, DIR)).toThrow(`${LOG} was changed while it was read: another program is writing to it.`);
    // Before the end is copied: it is longer than when it was looked at.
    const cut = market(5);
    cut.append(LOG, '{"v":3,"seq":6');
    growing(cut, 2, ',"ts":0');
    const before = read(cut);
    expect(() => recover(cut, DIR)).toThrow("another program is writing to it. It was not cut.");
    expect(read(cut)).toBe(`${before},"ts":0`);
  });

  it("the events of the result are only the good ones, after the end was cut off, too", () => {
    const fs = market(5);
    fs.append(LOG, '{"v":3,"seq":6');
    const r = recover(fs, DIR);
    expect([r.events.length, r.truncatedChars, r.state.lastSeq]).toEqual([5, 14, 5]);
    expect(recover(new MemoryFileSystem(), DIR).events).toEqual([]);
  });
});

describe("a good record that the engine can't handle", () => {
  /** An engine with a mistake: it can't cancel order 2. */
  const broken = () => {
    const apply = OrderBook.prototype.apply;
    return vi.spyOn(OrderBook.prototype, "apply").mockImplementation(function (this: OrderBook, c) {
      if (c.type === "Cancel" && c.orderId === 2) throw new RangeError("Maximum call stack size exceeded");
      return apply.call(this, c);
    });
  };
  const log = (more = ""): MemoryFileSystem => {
    const fs = new MemoryFileSystem();
    fs.create(LOG);
    fs.append(LOG, [buy(1, 100, 1), buy(2, 100, 1), cancel(2), buy(3, 100, 1)].map((command, i) => `${encodeEvent({ seq: (i + 1) as SeqNo, ts: 0, command })}\n`).join("") + more);
    return fs;
  };
  const failure = (fs: MemoryFileSystem, acceptLoss = false): unknown => {
    const before = contents(fs);
    try {
      recover(fs, DIR, { acceptLoss });
    } catch (e) {
      expect(contents(fs)).toEqual(before);
      return e;
    }
    return undefined;
  };

  it("is an error of the program that names the event, and no file is changed, also if a loss is accepted", () => {
    const newer = '{"v":4,"seq":5}';
    const spy = broken();
    try {
      for (const more of ["", '{"v":3']) {
        const e = failure(log(more), true);
        expect(e).toBeInstanceOf(EngineError);
        expect(String(e)).toContain("data/log.ndjson: the engine can't handle event 3: RangeError: Maximum call stack size exceeded.");
        expect((e as EngineError).cause).toBeInstanceOf(RangeError);
      }
      // What else is wrong with the log comes first: that needs somebody to do something.
      expect(failure(log("junk\n"))).toBeInstanceOf(DamagedLogError);
      expect(failure(log(`${newer.slice(0, -1)},"crc":"${crc32(newer)}"}\n`))).toBeInstanceOf(UnknownRecordError);
    } finally {
      spy.mockRestore();
    }
    expect(failure(log())).toBeUndefined(); // with the mistake repaired, the same log is fine
  });

  it("does not matter if a snapshot behind it was made with a better engine", () => {
    const fs = log();
    const r = recover(fs, DIR);
    writeSnapshot(fs, DIR, r.state, r.logEnd.sum);
    const spy = broken();
    try {
      expect(recover(fs, DIR).from).toBe(snapshotName(4));
    } finally {
      spy.mockRestore();
    }
  });
});
