// Markets that are damaged, not only crashed (D63): recovery refuses them and changes nothing, and what it cuts off a log is
// never gone. BUG_DIARY B14, B15, B16 and B20 have the stories.

import { describe, expect, it } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { afterRecord, EMPTY_LOG, encodeEvent, encodeEventV2, FileLogWriter, scanLog } from "../../src/log/eventLog.js";
import { replayEvents, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { MemoryFileSystem, type FileSystem } from "../../src/storage/fs.js";
import { CUT_PREFIX, DamagedLogError, LOG_NAME, recover } from "../../src/storage/recovery.js";
import { decodeSnapshot, encodeSnapshot, snapshotName, writeSnapshot } from "../../src/storage/snapshot.js";
import type { EngineCommand, SeqNo } from "../../src/domain/types.js";
import { buy, cancel, sell } from "../support/builders.js";

const DIR = "data";
const LOG = `${DIR}/${LOG_NAME}`;
const PER_EVENT = { durability: { kind: "per-event" } } as const;

const open = (fs: FileSystem, more: { snapshotEvery?: number; acceptLoss?: boolean } = {}, clock = new FakeClock()) => DurableExchange.open(fs, DIR, clock, { ...PER_EVENT, ...more });
const read = (fs: FileSystem, name = LOG_NAME): string => fs.read(`${DIR}/${name}`) as string;
const contents = (fs: MemoryFileSystem) => fs.list(DIR).map((name) => [name, read(fs, name)]);
/** Put another text in a file, as a damaged disk or an operator would. Everything is on the disk for sure then. */
function put(fs: MemoryFileSystem, text: string, name = LOG_NAME): void {
  fs.create(`${DIR}/${name}`);
  fs.append(`${DIR}/${name}`, text);
  fs.fsync(`${DIR}/${name}`);
  fs.fsyncDir(DIR);
}

const orders = (n: number, first = 1): EngineCommand[] => Array.from({ length: n }, (_, i) => (i % 3 === 2 ? cancel(first + i - 1) : i % 2 === 0 ? buy(first + i, 100, 2) : sell(first + i, 100, 1)));
function market(n: number, snapshotEvery?: number): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  const ex = open(fs, snapshotEvery === undefined ? {} : { snapshotEvery });
  for (const c of orders(n)) ex.submit(c);
  return fs;
}

/** The message of the refusal. Nothing may have changed. */
function refusal(fs: MemoryFileSystem, work: () => unknown = () => recover(fs, DIR)): string {
  const before = contents(fs);
  let message: string | undefined;
  try {
    work();
  } catch (e) {
    if (!(e instanceof DamagedLogError)) throw e;
    message = e.message;
  }
  if (message === undefined) throw new Error("recovery did not refuse");
  expect(contents(fs)).toEqual(before);
  return message;
}

/** Is every character that was in the log still there: in the log, or in the log and one file with its old end? */
function nothingIsGone(fs: MemoryFileSystem, before: string): boolean {
  const log = read(fs);
  if (!before.startsWith(log)) return false;
  return log === before || fs.list(DIR).some((name) => name.startsWith(CUT_PREFIX) && read(fs, name) === before.slice(log.length));
}

describe("a damaged market is refused", () => {
  it("one flipped bit, whichever it is, never costs an event without the operator's word", () => {
    const good = market(3);
    const text = read(good);
    for (let at = 0; at < text.length; at++) {
      for (let bit = 0; bit < 8; bit++) {
        const fs = good.copy();
        fs.corrupt(LOG, at, String.fromCharCode(text.charCodeAt(at) ^ (1 << bit)));
        const damaged = read(fs);
        refusal(fs);
        const r = recover(fs, DIR, { acceptLoss: true });
        expect(r.events.length).toBe(text.slice(0, at).split("\n").length - 1);
        expect(nothingIsGone(fs, damaged), `bit ${bit} of character ${at}`).toBe(true);
      }
    }
  });

  it("says what is wrong, what is still good and what can be done", () => {
    const fs = market(8, 4);
    fs.corrupt(LOG, read(fs).indexOf('"seq":2') + 20, "#");
    expect(refusal(fs)).toMatchInlineSnapshot(`
      "data/log.ndjson is damaged: record 2: checksum mismatch. No file was changed.
        Behind the damage there are 6 good record(s), number 3 to 8.
        snap-000000000008.json was written after event 8, so the log had at least that many.
        snap-000000000008.json is good and has the state after event 8.
        A crash does not leave this behind. Events that were confirmed may be lost, so this is not for recovery to decide.
        - If you have a good copy of the log, put it back.
        - To go on after event 1 without the rest:  npm run recover -- data --accept-loss
          What is cut off the log is then kept in a file next to it, and later snapshots are kept, too."
    `);
    expect(refusal(fs, () => open(fs))).toBe(refusal(fs)); // the server says the same
    const last = market(2);
    last.corrupt(LOG, read(last).length - 30, "#"); // nothing good behind it, and no snapshot
    expect(refusal(last)).toMatchInlineSnapshot(`
      "data/log.ndjson is damaged: record 2: checksum mismatch. No file was changed.
        A crash does not leave this behind. Events that were confirmed may be lost, so this is not for recovery to decide.
        - If you have a good copy of the log, put it back.
        - To go on after event 1 without the rest:  npm run recover -- data --accept-loss
          What is cut off the log is then kept in a file next to it, and later snapshots are kept, too."
    `);
  });

  it("a log that has lost its end, exactly between two records", () => {
    const fs = market(6, 5);
    put(fs, `${read(fs).split("\n").slice(0, 3).join("\n")}\n`);
    expect(refusal(fs).split("\n").slice(0, 3)).toEqual([
      "data/log.ndjson ends after event 3. No file was changed.",
      "  snap-000000000005.json was written after event 5, so the log had at least that many.",
      "  snap-000000000005.json is good and has the state after event 5.",
    ]);
  });

  it("a snapshot ahead of the log counts even if it can't be read; an older one that can is named", () => {
    const fs = market(8, 3);
    put(fs, `${read(fs).split("\n")[0]}\n`);
    fs.corrupt(`${DIR}/${snapshotName(6)}`, 40, "#");
    expect(refusal(fs)).toContain("snap-000000000006.json was written after event 6, so the log had at least that many.\n  snap-000000000003.json is good and has the state after event 3.");
    fs.corrupt(`${DIR}/${snapshotName(3)}`, 40, "#");
    expect(refusal(fs)).not.toContain("is good and has the state");
  });

  it("a log that is gone: no new market is started in its place, and nothing is written", () => {
    const fs = market(4, 2);
    fs.remove(LOG);
    expect(refusal(fs, () => open(fs)).split("\n")[0]).toBe("data/log.ndjson is missing. No file was changed.");
    expect(fs.list(DIR)).toEqual([snapshotName(2), snapshotName(4)]);
    const ex = open(fs, { acceptLoss: true });
    expect([ex.current().lastSeq, fs.list(DIR)]).toEqual([0, [LOG_NAME, `${snapshotName(2)}.stale`, `${snapshotName(4)}.stale`]]);
    expect(ex.submit(buy(1, 100, 1)).event.seq).toBe(1);
  });

  it("a missing record, and records that are there twice, as from two writers", () => {
    const fs = market(5);
    const lines = read(fs).split("\n");
    put(fs, [...lines.slice(0, 1), ...lines.slice(2)].join("\n"));
    expect(refusal(fs)).toContain("is damaged: record 2: seq 3. No file was changed.\n  Behind the damage there are 3 good record(s), number 3 to 5.");
    put(fs, [...lines.slice(0, 3), ...lines.slice(2)].join("\n"));
    expect(refusal(fs)).toContain("is damaged: record 4: seq 3. No file was changed.\n  Behind the damage there are 3 good record(s), number 3 to 5.");
  });

  it("a log that some tool has saved again: with Windows line ends, with a mark at its start, with an empty line at its end", () => {
    const text = read(market(3));
    for (const saved of [text.replaceAll("\n", "\r\n"), `\ufeff${text}`, `${text}\n`]) {
      const fs = market(3);
      put(fs, saved);
      refusal(fs);
    }
  });

  it("zeros over the end of the log are damage, unless they are just the last write that did not get to the disk", () => {
    const text = read(market(9));
    const wiped = (n: number) => {
      const fs = market(9);
      put(fs, text.slice(0, -n) + "\0".repeat(n));
      return fs;
    };
    const last = text.length - text.lastIndexOf("\n", text.length - 2) - 1;
    expect(recover(wiped(last), DIR).events.length).toBe(8);
    for (const n of [1, last - 1, last + 1, 600]) refusal(wiped(n));
  });

  it("a v2 log is refused, too, although its records have no checksum", () => {
    const v2 = (seq: number) => encodeEventV2({ seq: seq as SeqNo, ts: 0, command: buy(seq, 100, 1) });
    const fs = new MemoryFileSystem();
    put(fs, `${v2(1)}\n${v2(2).replace('"v":2', '"v":"')}\n${v2(3)}\n`);
    expect(refusal(fs)).toContain("record 2: not valid JSON. No file was changed.\n  Behind the damage there are 1 good record(s), number 3 to 3.");
    put(fs, `${v2(1)}\n${v2(2).slice(0, 30)}`);
    expect(recover(fs, DIR)).toMatchObject({ truncatedChars: 30, keptIn: "log.cut-000000000002" });
  });

  it("every other market opens by itself: a new one, one after a normal stop, one with a write that was cut short", () => {
    expect(recover(new MemoryFileSystem(), DIR)).toMatchObject({ events: [], keptIn: undefined, logEnd: EMPTY_LOG });
    expect(recover(market(5, 2), DIR)).toMatchObject({ truncatedChars: 0, keptIn: undefined, skippedSnapshots: [] });
    const fs = market(5, 2);
    const text = read(fs);
    put(fs, text.slice(0, -20));
    const r = recover(fs, DIR);
    expect([r.events.length, r.keptIn, r.from]).toEqual([4, "log.cut-000000000005", snapshotName(4)]);
    expect(read(fs) + read(fs, "log.cut-000000000005")).toBe(text.slice(0, -20));
  });
});

describe("what is cut off or set aside is kept", () => {
  it("a second accident at the same place does not replace what was kept in the first one", () => {
    const fs = market(4, 2);
    const first = [read(fs), read(fs, snapshotName(4))];
    fs.corrupt(LOG, 5, "#");
    const damaged = read(fs);
    const other = open(fs, { acceptLoss: true, snapshotEvery: 2 }, new FakeClock(500)); // other events, with the same numbers
    for (const c of orders(4, 20)) other.submit(c);
    const second = [read(fs), read(fs, snapshotName(4))];
    expect(second[1]).not.toBe(first[1]);
    fs.corrupt(LOG, 5, "#");
    recover(fs, DIR, { acceptLoss: true });
    expect(fs.list(DIR)).toEqual([
      "log.cut-000000000001",
      "log.cut-000000000001.2",
      LOG_NAME,
      `${snapshotName(2)}.2.stale`,
      `${snapshotName(2)}.stale`,
      `${snapshotName(4)}.2.stale`,
      `${snapshotName(4)}.stale`,
    ]);
    expect([read(fs, "log.cut-000000000001"), read(fs, `${snapshotName(4)}.stale`)]).toEqual([damaged, first[1]]);
    expect([read(fs, "log.cut-000000000001.2").length, read(fs, `${snapshotName(4)}.2.stale`)]).toEqual([second[0]?.length, second[1]]);
    expect(recover(fs, DIR)).toMatchObject({ events: [], skippedSnapshots: [] }); // nothing of this is ever used again
  });

  it("the same bytes are kept once, however often a recovery has to begin again; other bytes at the same place are kept, too", () => {
    const fs = market(2);
    const text = read(fs);
    const names = () => fs.list(DIR).filter((n) => n.startsWith(CUT_PREFIX));
    const again = (end: string): string | undefined => (put(fs, end), recover(fs, DIR).keptIn);
    for (let i = 0; i < 2; i++) expect(again(text.slice(0, -30))).toBe("log.cut-000000000002");
    for (let i = 0; i < 2; i++) expect(again(text.slice(0, -31))).toBe("log.cut-000000000002.2");
    expect(names()).toEqual(["log.cut-000000000002", "log.cut-000000000002.2"]);
    // A byte that is no text looks the same as every other one of these, so here equal is not sure to be equal.
    const odd = `${text.slice(0, -30)}\ufffd`;
    for (const n of [3, 4]) expect(again(odd)).toBe(`log.cut-000000000002.${n}`);
    expect(names()).toEqual(["log.cut-000000000002", "log.cut-000000000002.2", "log.cut-000000000002.3", "log.cut-000000000002.4"]);
  });

  it("a file that is there already counts only when all of it is on the disk", () => {
    const fs = market(2);
    const end = read(fs).split("\n")[1]?.slice(0, -5) as string;
    put(fs, `${read(fs).split("\n")[0]}\n${end}`);
    fs.create(`${DIR}/log.cut-000000000002`); // somebody has made this copy by hand, and the system has not written it yet
    fs.append(`${DIR}/log.cut-000000000002`, end);
    expect(recover(fs, DIR).keptIn).toBe("log.cut-000000000002");
    fs.crash();
    expect(read(fs, "log.cut-000000000002")).toBe(end);
  });

  it("a log that changes while recovery reads it is not cut", () => {
    const fs = market(3);
    const text = read(fs);
    put(fs, text.slice(0, -10)); // what a reader can see while the server is writing this record
    const live = new Proxy(fs, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          if (key === "copyEnd") target.append(LOG, text.slice(-10)); // now the rest of it is written
          return result;
        };
      },
    });
    expect(() => recover(live, DIR)).toThrow(`${LOG} was changed while it was read: another program is writing to it. It was not cut.`);
    expect(read(fs)).toBe(text);
    expect(recover(fs, DIR).events.length).toBe(3);
  });
});

describe("a recovery that is itself cut short, at every single step", () => {
  const CHANGES: readonly PropertyKey[] = ["create", "append", "truncate", "rename", "fsync", "fsyncDir", "remove", "copyEnd"];
  /** The same disk, for a process that dies just before its change number `n` (from 0). */
  function mortal(fs: MemoryFileSystem, n: number): FileSystem {
    let left = n;
    return new Proxy(fs, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (CHANGES.includes(key) && left-- === 0) throw new Error("the process died");
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  }
  const ends: [string, (fs: MemoryFileSystem) => void][] = [
    ["only the process dies", () => {}],
    ["power cut, nothing more survives", (fs) => fs.crash()],
    ["power cut, all of it survives", (fs) => fs.crash((_p, n) => n)],
    ["power cut, a part of it survives", (fs) => fs.crash((_p, n) => n >> 1)],
  ];

  for (const [what, spoil, good, acceptLoss] of [
    ["an unfinished write", (text: string) => text.slice(0, -40), 6, false],
    ["an accepted loss", (text: string) => text.replace('"seq":3', '"seq":8'), 2, true],
  ] as const) {
    it(`${what}: no byte is ever gone, and the next recovery comes to the same end`, () => {
      const base = market(7, acceptLoss ? 3 : undefined);
      const before = spoil(read(base));
      put(base, before);
      const whole = base.copy();
      const want = recover(whole, DIR, { acceptLoss });
      expect(want.events.length).toBe(good);
      const kept = contents(whole);

      let steps = 0;
      for (let done = false; !done; steps++) {
        for (const [end, crash] of ends) {
          const fs = base.copy();
          try {
            recover(mortal(fs, steps), DIR, { acceptLoss });
            done = true; // it needs fewer changes than this
          } catch (e) {
            expect(e).toEqual(new Error("the process died"));
          }
          crash(fs);
          const where = `before change ${steps}, ${end}`;
          expect(nothingIsGone(fs, before), where).toBe(true);
          const again = recover(fs, DIR, { acceptLoss });
          expect(stateHash(again.state), where).toBe(stateHash(want.state));
          expect(contents(fs).filter(([name]) => !name?.endsWith(".tmp")), where).toEqual(kept); // also: only one copy
          fs.crash();
          expect(contents(fs).filter(([name]) => !name?.endsWith(".tmp")), `${where}, and a power cut after the second one`).toEqual(kept);
        }
      }
      expect(steps - 1).toBe(acceptLoss ? 9 : 7); // copy, fsync, rename, fsync of the directory; cut, fsync; 2 snapshots; fsync of the directory
    });
  }

  it("a new market: its log is there after a power cut as soon as the first command is accepted", () => {
    for (let n = 0; ; n++) {
      const fs = new MemoryFileSystem();
      let accepted = false;
      try {
        open(mortal(fs, n)).submit(buy(1, 100, 1));
        accepted = true;
      } catch (e) {
        expect(e).toEqual(new Error("the process died"));
      }
      fs.crash();
      expect(open(fs).current().lastSeq, `before change ${n}`).toBeGreaterThanOrEqual(accepted ? 1 : 0);
      if (accepted) return expect(n).toBe(5); // create, fsync, fsync of the directory; append, fsync
    }
  });
});

describe("a snapshot belongs to one log (D63)", () => {
  it("a snapshot of another history is not used, although it is whole and not ahead: the state is the one of the log", () => {
    // The log is damaged, the loss is accepted, the market goes on. Then somebody finds a good copy of the old log.
    const fs = market(9);
    const backup = read(fs);
    fs.corrupt(LOG, 5, "#");
    const other = open(fs, { acceptLoss: true, snapshotEvery: 4 }, new FakeClock(500));
    for (const c of orders(5, 20)) other.submit(c);
    put(fs, backup);
    const r = recover(fs, DIR);
    expect(r.skippedSnapshots).toEqual([`${snapshotName(4)}: it was made from another log than the one next to it`]);
    expect([r.from, r.events.length, stateHash(r.state)]).toEqual(["empty", 9, stateHash(replayEvents(r.events).state)]);
    expect(fs.list(DIR)).toContain(snapshotName(4)); // left where it is
  });

  it("one record that is different, at any place before the snapshot, is enough; what comes after it does not matter", () => {
    const fs = market(6, 6);
    const lines = read(fs).trimEnd().split("\n");
    const other = (seq: number) => encodeEvent({ seq: seq as SeqNo, ts: 77, command: buy(seq, 90, 1) });
    for (let k = 1; k <= 6; k++) {
      const c = fs.copy();
      put(c, lines.map((l, i) => (i === k - 1 ? other(k) : l) + "\n").join(""));
      expect(recover(c, DIR).skippedSnapshots, `record ${k}`).toHaveLength(1);
    }
    put(fs, `${lines.join("\n")}\n${other(7)}\n`);
    expect(recover(fs, DIR)).toMatchObject({ from: snapshotName(6), replayed: 1, skippedSnapshots: [] });
  });

  it("every snapshot that the exchange writes has the checksum of its log, also after a restart; one without it still loads", () => {
    const fs = market(3, 2);
    const ex = open(fs, { snapshotEvery: 2 });
    for (const c of orders(3, 10)) ex.submit(c);
    const sums = [EMPTY_LOG];
    scanLog(read(fs), (line) => sums.push(afterRecord(sums.at(-1) ?? EMPTY_LOG, line)));
    expect([2, 4, 6].map((n) => (JSON.parse(read(fs, snapshotName(n))) as { log: string }).log)).toEqual([2, 4, 6].map((n) => sums[n]?.sum));
    expect(sums[6]?.length).toBe(read(fs).length);

    expect(new FileLogWriter(LOG, fs).sum()).toBeUndefined(); // a writer that was not told where the log ends

    const text = read(fs, snapshotName(6));
    expect(decodeSnapshot(text, () => sums[6]?.sum).ok).toBe(true);
    expect(decodeSnapshot(text, () => undefined).ok).toBe(true);
    expect(decodeSnapshot(text, () => sums[5]?.sum)).toEqual({ ok: false, error: "it was made from another log than the one next to it" });
    writeSnapshot(fs, DIR, ex.current()); // as the versions before D63 did
    expect(read(fs, snapshotName(6))).toBe(encodeSnapshot(ex.current()));
    expect(recover(fs, DIR)).toMatchObject({ from: snapshotName(6), skippedSnapshots: [] });
  });

  it("one of an older version does not name its log: it is used only if the log gives the same state, also in what the state hash does not cover", () => {
    const run = (n: number, ...commands: EngineCommand[]) => {
      const fs = new MemoryFileSystem();
      const ex = open(fs);
      for (const c of commands) ex.submit(c);
      writeSnapshot(fs, DIR, ex.current());
      ex.submit(buy(n, 90, 1));
      return fs;
    };
    const mine = run(9, buy(1, 100, 1, "P1"), cancel(1));
    expect(recover(mine, DIR)).toMatchObject({ from: snapshotName(2), replayed: 1, skippedSnapshots: [] });
    for (const other of [run(9, buy(1, 100, 1, "P1"), buy(2, 99, 1)), run(9, buy(1, 100, 1, "P2"), cancel(1))]) {
      const fs = mine.copy();
      put(fs, read(other)); // a log from another history, for example from a backup
      const r = recover(fs, DIR);
      expect([r.from, r.replayed, r.skippedSnapshots]).toEqual(["empty", 3, [`${snapshotName(2)}: the log next to it gives another state`]]);
      expect(encodeSnapshot(r.state)).toBe(encodeSnapshot(replayEvents(scanLog(read(other)).events).state));
    }
  });

  it("records without a checksum of their own count as well", () => {
    const v2 = (seq: number, qty: number) => `${encodeEventV2({ seq: seq as SeqNo, ts: 0, command: buy(seq, 100, qty) })}\n`;
    const fs = new MemoryFileSystem();
    put(fs, v2(1, 1) + v2(2, 1));
    open(fs).snapshot();
    expect(recover(fs, DIR).from).toBe(snapshotName(2));
    put(fs, v2(1, 3) + v2(2, 1));
    expect(recover(fs, DIR)).toMatchObject({ from: "empty", skippedSnapshots: [`${snapshotName(2)}: it was made from another log than the one next to it`] });
  });
});

describe("a second writer (D64)", () => {
  it("the first one to write wins; the other one stops before it writes anything", () => {
    const fs = market(2);
    const [a, b] = [open(fs), open(fs)]; // as if the lock had failed
    expect(a.submit(buy(10, 100, 1)).event.seq).toBe(3);
    const log = read(fs);
    expect(() => b.submit(buy(11, 100, 1))).toThrow(/^data\/log\.ndjson has \d+ bytes instead of \d+: somebody else has changed it\. Nothing was written\.$/);
    expect(() => b.submit(buy(12, 100, 1))).toThrow("the exchange stopped after an error");
    expect(() => b.snapshot()).toThrow("the exchange stopped after an error");
    expect(read(fs)).toBe(log);
    expect(a.submit(buy(11, 100, 1)).event.seq).toBe(4);
    expect(recover(fs, DIR).events.length).toBe(4);
  });

  it("the same for one that writes many events at once", () => {
    const fs = market(2);
    const [a, b] = [open(fs), open(fs)];
    const { event } = a.submit(buy(10, 100, 1));
    const log = read(fs);
    expect(() => b.takeAll(() => void b.take({ ...event, command: buy(11, 100, 1) }))).toThrow(/ has \d+ bytes instead of \d+: somebody else has changed it\. Nothing was written\.$/);
    expect(read(fs)).toBe(log);
    expect(() => b.submit(buy(12, 100, 1))).toThrow("the exchange stopped after an error");
  });

  it("a log that has become shorter is noticed as well", () => {
    const fs = market(2);
    const ex = open(fs);
    put(fs, "");
    expect(() => ex.submit(buy(10, 100, 1))).toThrow("data/log.ndjson has 0 bytes instead of ");
  });
});
