// Durable log (CRC, fsync policy), snapshots, crash recovery, fault injection (D37-D41).

import { createHash } from "node:crypto";
import { crc32 as zlibCrc32 } from "node:zlib";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { crc32 } from "../../src/log/crc32.js";
import { EMPTY_LOG, encodeEvent, encodeEventV2, FileLogWriter, parseEventLine, scanLog } from "../../src/log/eventLog.js";
import { stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { DamagedLogError, LOG_NAME, recover, UnknownRecordError } from "../../src/storage/recovery.js";
import { decodeSnapshot, encodeSnapshot, listSnapshots, snapshotName, snapshotSeq, writeSnapshot } from "../../src/storage/snapshot.js";
import type { EngineCommand, RiskConfig, SeqNo } from "../../src/domain/types.js";
import { checkCommands, engineCommandsArb, propParams } from "../gen/commands.js";
import { amend, buy, cancel, postSell, sell, who } from "../support/builders.js";

const DIR = "data";
const LOG = `${DIR}/${LOG_NAME}`;

/** Run commands on a durable exchange; return the FS and the state hash after every event (index = seq). */
function runDurable(cmds: readonly EngineCommand[], opts: { snapshotEvery?: number; durability?: "none" | "per-event" | number } = {}) {
  const fs = new MemoryFileSystem();
  const d = opts.durability ?? "per-event";
  const durability = d === "none" ? ({ kind: "none" } as const) : d === "per-event" ? ({ kind: "per-event" } as const) : ({ kind: "batch", every: d } as const);
  const ex = DurableExchange.open(fs, DIR, new FakeClock(), { durability, ...(opts.snapshotEvery === undefined ? {} : { snapshotEvery: opts.snapshotEvery }) });
  const hashes = [stateHash(ex.current())];
  for (const c of cmds) {
    ex.submit(c);
    hashes.push(stateHash(ex.current()));
  }
  return { fs, ex, hashes };
}

const contents = (fs: MemoryFileSystem) => fs.list(DIR).map((name) => [name, fs.read(`${DIR}/${name}`)]);

/** What recovery gives after somebody has accepted the loss. If the market is damaged it must first refuse, and change nothing (D63). */
function recoverAnyway(fs: MemoryFileSystem) {
  const before = contents(fs);
  try {
    return recover(fs, DIR);
  } catch (e) {
    if (!(e instanceof DamagedLogError)) throw e;
    expect(contents(fs)).toEqual(before);
  }
  return recover(fs, DIR, { acceptLoss: true }); // must not throw
}

/** Recovery must give exactly the state after some prefix k of the events, and say k. */
function expectPrefix(fs: MemoryFileSystem, hashes: readonly string[]): number {
  const r = recoverAnyway(fs);
  const k = r.state.lastSeq;
  if (k > hashes.length - 1) throw new Error(`recovered seq ${k} but only ${hashes.length - 1} events were ever written`);
  if (stateHash(r.state) !== hashes[k]) throw new Error(`recovered state at seq ${k} has the wrong hash (from ${r.from})`);
  if (r.events.length !== k) throw new Error(`log prefix ${r.events.length} != state seq ${k}`);
  return k;
}

const params = <T>(runs: number) => ({ ...propParams<T>(runs) });

describe("log v3: CRC-32 per record (D38)", () => {
  it("crc32 matches the standard check value", () => {
    expect(crc32("123456789")).toBe("cbf43926");
    expect(crc32("")).toBe("00000000");
  });

  it("crc32 is the one of zlib for any text, also if it is not ASCII", () => {
    const check = (text: string): void => {
      expect(crc32(text), JSON.stringify(text)).toBe(zlibCrc32(text).toString(16).padStart(8, "0"));
    };
    for (const text of ["\x7f", "\x80", "a\u00e9", "\u20ac", "\ud83d\ude00", "\ud83d"]) check(text);
    fc.assert(fc.property(fc.string({ unit: "binary", maxLength: 40 }), check));
    fc.assert(fc.property(fc.string({ unit: "grapheme-ascii", maxLength: 40 }), check));
  });

  it("any changed character is caught by the checksum or the parser", () => {
    const line = encodeEvent({ seq: 1 as SeqNo, ts: 5, command: buy(1, 100, 2, "alice") });
    expect(parseEventLine(line).ok).toBe(true);
    for (let i = 0; i < line.length; i++) {
      const bad = line.slice(0, i) + (line[i] === "1" ? "2" : "1") + line.slice(i + 1);
      expect(parseEventLine(bad).ok, `char ${i}`).toBe(false);
    }
  });

  it("a bad checksum says so; text after a valid checksum is not accepted", () => {
    const line = encodeEvent({ seq: 1 as SeqNo, ts: 5, command: cancel(3) });
    expect(parseEventLine(line.replace('"ts":5', '"ts":6'))).toEqual({ ok: false, error: "checksum mismatch" });
    expect(parseEventLine(`${line}x`).ok).toBe(false);
    expect(parseEventLine(`${line} `).ok).toBe(false);
  });

  it("v3 needs its crc, older versions must not have one", () => {
    const v2 = encodeEventV2({ seq: 1 as SeqNo, ts: 0, command: cancel(1) });
    expect(parseEventLine(v2.replace('"v":2', '"v":3'))).toEqual({ ok: false, error: 'v3 records end with a "crc" field' });
    expect(parseEventLine(`${v2.slice(0, -1)},"crc":"${crc32(v2)}"}`)).toEqual({ ok: false, error: 'v2 records have no "crc" field' });
  });
});

describe("scanLog: the longest valid prefix", () => {
  const l1 = encodeEvent({ seq: 1 as SeqNo, ts: 0, command: buy(1, 100, 1) });
  const l2 = encodeEvent({ seq: 2 as SeqNo, ts: 0, command: sell(2, 101, 1) });
  const l3 = encodeEvent({ seq: 3 as SeqNo, ts: 0, command: cancel(1) });

  it("stops at a torn (partial) record, a corrupt record or a seq gap", () => {
    expect(scanLog(`${l1}\n${l2}\n${l3.slice(0, 10)}`)).toMatchObject({ validLength: l1.length + l2.length + 2, stop: `partial record at char ${l1.length + l2.length + 2}` });
    expect(scanLog(`${l1}\n${l2.replace("101", "102")}\n${l3}\n`)).toMatchObject({ validLength: l1.length + 1, stop: "record 2: checksum mismatch" });
    expect(scanLog(`${l1}\n${l3}\n`)).toMatchObject({ validLength: l1.length + 1, stop: "record 2: seq 3" });
    expect(scanLog(`${l1}\n${l2}\n${l3}\n`)).toMatchObject({ validLength: l1.length + l2.length + l3.length + 3, stop: undefined });
  });

  it("v1, v2 and v3 records can follow each other (an old log continued by the new writer)", () => {
    const v1 = '{"seq":1,"ts":0,"command":{"type":"NewLimit","orderId":1,"side":"Buy","price":100,"qty":1}}';
    const v2 = encodeEventV2({ seq: 2 as SeqNo, ts: 0, command: sell(2, 100, 1) });
    expect(scanLog(`${v1}\n${v2}\n${l3}\n`).events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });
});

describe("durability policy (D39)", () => {
  const ev = (seq: number) => ({ seq: seq as SeqNo, ts: 0, command: buy(seq, 100, 1) });
  const synced = (fs: MemoryFileSystem) => {
    const c = fs.copy();
    c.crash();
    return (c.read("x.log") ?? "").split("\n").filter(Boolean).length;
  };
  const make = () => {
    const fs = new MemoryFileSystem();
    fs.create("x.log");
    fs.fsyncDir("");
    return fs;
  };

  it("none: nothing is durable until a flush", () => {
    const fs = make();
    const w = new FileLogWriter("x.log", fs, { kind: "none" });
    for (let i = 1; i <= 3; i++) w.append(ev(i));
    expect(synced(fs)).toBe(0);
  });

  it("per-event: every append is durable before it returns", () => {
    const fs = make();
    const w = new FileLogWriter("x.log", fs, { kind: "per-event" });
    for (let i = 1; i <= 3; i++) {
      w.append(ev(i));
      expect(synced(fs)).toBe(i);
    }
  });

  it("batch(3): every 3rd append, and flush(), make the log durable", () => {
    const fs = make();
    const w = new FileLogWriter("x.log", fs, { kind: "batch", every: 3 });
    const seen = [1, 2, 3, 4, 5].map((i) => (w.append(ev(i)), synced(fs)));
    expect(seen).toEqual([0, 0, 3, 3, 3]);
    w.flush();
    expect(synced(fs)).toBe(5);
  });

  it("together: one write with one fsync at the end, whatever the policy is; after that every append is one again", () => {
    class Watched extends MemoryFileSystem {
      calls: string[] = [];
      override append(path: string, data: string, at?: number): void {
        this.calls.push(`${data.split("\n").length - 1} at ${at}`);
        super.append(path, data, at);
      }
      override fsync(path: string): void {
        this.calls.push("fsync");
        super.fsync(path);
      }
      since = (): string[] => this.calls.splice(0);
    }
    const [one, four] = [1, 4].map((n) => Array.from({ length: n }, (_, i) => `${encodeEvent(ev(i + 1))}\n`).join("").length);
    for (const [end, places] of [[EMPTY_LOG, [0, one, four]], [undefined, [undefined, undefined, undefined]]] as const) {
      const fs = new Watched();
      fs.create("x.log");
      fs.fsyncDir("");
      const w = new FileLogWriter("x.log", fs, { kind: "per-event" }, end);
      w.append(ev(1));
      expect(fs.since()).toEqual([`1 at ${places[0]}`, "fsync"]);
      const said = w.together(() => {
        for (const seq of [2, 3, 4]) w.append(ev(seq));
        expect([fs.since(), synced(fs)]).toEqual([[], 1]); // nothing of it is there yet
        return "done";
      });
      expect([said, fs.since(), synced(fs)]).toEqual(["done", [`3 at ${places[1]}`, "fsync"], 4]);
      w.together(() => {});
      w.flush();
      expect(fs.since()).toEqual([]);
      w.append(ev(5));
      expect(fs.since()).toEqual([`1 at ${places[2]}`, "fsync"]);
      // What was appended before an error is in the engine already, so it has to be in the log as well.
      const stop = (): never => {
        w.append(ev(6));
        throw new Error("stop");
      };
      expect(() => w.together(stop)).toThrow("stop");
      expect(synced(fs)).toBe(6);
      expect(scanLog(fs.read("x.log") as string)).toMatchObject({ stop: undefined, events: [1, 2, 3, 4, 5, 6].map((seq) => ({ seq })) });
    }
  });

  it("an fsync error is thrown (fatal), not retried", () => {
    const fs = make();
    const w = new FileLogWriter("x.log", fs, { kind: "per-event" });
    fs.failNextFsync = true;
    expect(() => w.append(ev(1))).toThrow("injected fsync failure: fsync x.log");
    expect(() => new FileLogWriter("x.log", fs, { kind: "batch", every: 0 })).toThrow("batch size must be a positive integer, got 0");
  });
});

describe("snapshots (D40)", () => {
  it("round trip: a decoded snapshot has the same hash, owners and lifecycle", () => {
    checkCommands(
      engineCommandsArb(40),
      (cmds) => {
        let s: EngineState = initialState();
        cmds.forEach((c, i) => (s = stepInPlace(s, { seq: (i + 1) as SeqNo, ts: 0, command: c }).state));
        const back = decodeSnapshot(encodeSnapshot(s));
        if (!back.ok) throw new Error(back.error);
        expect(stateHash(back.value)).toBe(stateHash(s));
        expect(back.value.book.ownerList()).toEqual(s.book.ownerList());
        expect(back.value.book.filledList()).toEqual(s.book.filledList());
        expect(back.value.risk).toEqual(s.risk);
      },
      params(100),
    );
  });

  it("a restored book is identical: same snapshot, owners and filled counts; overrides with a missing limit survive", () => {
    const config: RiskConfig = { collarTicks: 9, overrides: [{ participant: who("alice"), maxOrderQty: 3 }, { participant: who("bob"), maxAbsPosition: 4 }] };
    const { ex } = runDurable([{ type: "ConfigSet", config }, buy(1, 100, 3, "alice"), buy(2, 99, 1, "bob"), sell(3, 100, 2, "carol"), postSell(4, 103, 1, "bob")]);
    const back = decodeSnapshot(encodeSnapshot(ex.current()));
    if (!back.ok) throw new Error(back.error);
    expect(back.value.book.snapshot()).toEqual(ex.current().book.snapshot());
    expect(back.value.book.filledList()).toEqual([[1, 2]]);
    expect(back.value.risk.config).toStrictEqual(config);
  });

  it("rejects wrong versions, missing fields, a lastSeq that disagrees, and a state that does not rebuild to its hash", () => {
    const { ex } = runDurable([buy(1, 100, 2), sell(2, 101, 1)]);
    const good = JSON.parse(encodeSnapshot(ex.current())) as Record<string, unknown>;
    const sha = (t: string) => createHash("sha256").update(t).digest("hex");
    const with_ = (patch: Record<string, unknown>) => JSON.stringify({ ...good, ...patch });
    expect(decodeSnapshot(with_({ v: 2 }))).toEqual({ ok: false, error: "not a v1 snapshot" });
    expect(decodeSnapshot(with_({ state: 5 }))).toEqual({ ok: false, error: "not a v1 snapshot" });
    expect(decodeSnapshot(with_({ hash: 5 }))).toEqual({ ok: false, error: "not a v1 snapshot" });
    expect(decodeSnapshot(with_({ lastSeq: "2" }))).toEqual({ ok: false, error: "not a v1 snapshot" });
    expect(decodeSnapshot(with_({ lastSeq: 9 }))).toEqual({ ok: false, error: "lastSeq does not match the state" });
    // A state whose hash matches its text but whose bids are listed worst-first: the rebuilt book sorts
    // them, so it hashes differently and is not trusted.
    const state = '{"lastSeq":2,"bids":[[99,[[2,1,"P1"]]],[100,[[1,2,"P1"]]]],"asks":[],"usedIds":[1,2],"risk":{"config":[null,null,null,[]],"positions":[],"lastTradePrice":null},"phase":["Continuous"]}';
    expect(decodeSnapshot(with_({ state, hash: sha(state), owners: [], filled: [] }))).toEqual({ ok: false, error: "restored state hashes differently" });
    expect(decodeSnapshot(with_({ owners: 7 }))).toMatchObject({ ok: false, error: expect.stringMatching(/^unreadable snapshot: /) });
  });

  it("the temp file is fsynced before the rename, so a crash right after a snapshot keeps it whole", () => {
    const { fs, hashes } = runDurable([buy(1, 100, 2), sell(2, 101, 1), buy(3, 99, 1)], { snapshotEvery: 3 });
    fs.crash();
    const r = recover(fs, DIR);
    expect([r.from, r.replayed, r.skippedSnapshots]).toEqual([snapshotName(3), 0, []]);
    expect(stateHash(r.state)).toBe(hashes[3]);
  });

  it("a snapshot whose state was changed is rejected", () => {
    const { ex } = runDurable([buy(1, 100, 2), sell(2, 101, 1)]);
    const text = encodeSnapshot(ex.current()).replace("[[1,2,", "[[1,3,");
    expect(decodeSnapshot(text)).toEqual({ ok: false, error: "hash does not match the state" });
    expect(decodeSnapshot("{oops").ok).toBe(false);
  });

  it("is written as temp -> fsync -> rename -> fsync dir; temp files are never used", () => {
    const { fs, ex } = runDurable([buy(1, 100, 2)]);
    expect(writeSnapshot(fs, DIR, ex.current())).toBe(snapshotName(1));
    fs.create(`${DIR}/${snapshotName(9)}.tmp`);
    expect(listSnapshots(fs, DIR)).toEqual([snapshotName(1)]);
    const c = fs.copy();
    c.crash();
    expect(listSnapshots(c, DIR)).toEqual([snapshotName(1)]); // rename + fsyncDir made it durable
  });
});

describe("recovery (D41)", () => {
  const cmds: EngineCommand[] = [buy(1, 100, 5, "alice"), sell(2, 101, 3, "bob"), postSell(3, 102, 1, "bob"), amend(1, { qty: 2 }), sell(4, 100, 1, "carol"), { type: "ConfigSet", config: { maxOrderQty: 4 } }, buy(5, 99, 9)];

  it("an intact directory recovers the full state, from the latest snapshot plus the log suffix", () => {
    const { fs, hashes } = runDurable(cmds, { snapshotEvery: 3 });
    const r = recover(fs, DIR);
    expect([r.from, r.replayed, r.truncatedChars, r.state.lastSeq]).toEqual([snapshotName(6), 1, 0, 7]);
    expect(stateHash(r.state)).toBe(hashes[7]);
  });

  it("flush() makes a batch-policy log durable", () => {
    const fs = new MemoryFileSystem();
    const ex = DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "batch", every: 100 } });
    for (const c of cmds.slice(0, 3)) ex.submit(c);
    const lost = fs.copy();
    lost.crash();
    expect(recover(lost, DIR).state.lastSeq).toBe(0);
    ex.flush();
    fs.crash();
    expect(recover(fs, DIR).state.lastSeq).toBe(3);
  });

  it("a bad newest snapshot is skipped for an older one", () => {
    const { fs, hashes } = runDurable(cmds, { snapshotEvery: 3 });
    fs.corrupt(`${DIR}/${snapshotName(6)}`, 40, "#");
    const r = recover(fs, DIR);
    expect(r.from).toBe(snapshotName(3));
    expect(r.skippedSnapshots[0]).toMatch(/^snap-000000000006\.json: /);
    expect(stateHash(r.state)).toBe(hashes[7]);
  });

  it("a torn last record is cut off and the exchange continues after it", () => {
    const { fs, hashes } = runDurable(cmds);
    fs.truncate(LOG, (fs.read(LOG) as string).length - 5);
    const ex = DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "per-event" } });
    expect(ex.recovered.state.lastSeq).toBe(6);
    expect(ex.recovered.truncatedChars).toBeGreaterThan(0);
    expect(stateHash(ex.current())).toBe(hashes[6]);
    expect(ex.submit(cancel(5)).event.seq).toBe(7);
    expect(scanLog(fs.read(LOG) as string)).toMatchObject({ stop: undefined });
    expect(scanLog(fs.read(LOG) as string).events).toHaveLength(7);
  });

  it("crash between append and apply: the logged event is applied on recovery", () => {
    const { fs, hashes } = runDurable(cmds.slice(0, 4));
    const event = { seq: 5 as SeqNo, ts: 0, command: cmds[4] as EngineCommand };
    new FileLogWriter(LOG, fs, { kind: "per-event" }).append(event); // logged, then the process died
    fs.crash();
    const r = recover(fs, DIR);
    const expected = stepInPlace(recover(runDurable(cmds.slice(0, 4)).fs, DIR).state, event).state;
    expect(r.state.lastSeq).toBe(5);
    expect(stateHash(r.state)).toBe(stateHash(expected));
    expect(hashes).toHaveLength(5);
  });

  it("crash in the middle of a snapshot write: the half-written temp file is ignored", () => {
    const { fs, ex, hashes } = runDurable(cmds);
    const tmp = `${DIR}/${snapshotName(7)}.tmp`;
    fs.create(tmp);
    fs.append(tmp, encodeSnapshot(ex.current()).slice(0, 30)); // died before fsync + rename
    fs.fsyncDir(DIR);
    fs.crash();
    const r = recover(fs, DIR);
    expect(r.from).toBe("empty");
    expect(stateHash(r.state)).toBe(hashes[7]);
  });

  it("a snapshot ahead of the (cut) log is not trusted", () => {
    const { fs, hashes } = runDurable(cmds, { snapshotEvery: 6 });
    const text = fs.read(LOG) as string;
    fs.truncate(LOG, text.indexOf('"seq":5') - 6); // keep records 1..4
    expect(() => recover(fs, DIR)).toThrow(DamagedLogError); // the log was flushed before the snapshot, so events are missing
    const r = recover(fs, DIR, { acceptLoss: true });
    expect(r.state.lastSeq).toBe(4);
    expect(r.skippedSnapshots).toEqual([`${snapshotName(6)}: lastSeq 6 is beyond the log (4 events)`]);
    expect(stateHash(r.state)).toBe(hashes[4]);
  });
});

// Found by the simulator (BUG_DIARY B3 to B7), each written as its smallest sequence.
describe("promises that broke around a restart (D49, D50)", () => {
  const perEvent = { durability: { kind: "per-event" } } as const;
  const batch3 = { durability: { kind: "batch", every: 3 } } as const;
  const open = (fs: MemoryFileSystem, opts: Parameters<typeof DurableExchange.open>[3] = perEvent) => DurableExchange.open(fs, DIR, new FakeClock(), opts);
  const survivors = (fs: MemoryFileSystem): number => {
    const c = fs.copy();
    c.crash();
    return recover(c, DIR).state.lastSeq;
  };

  it("after a failed fsync the exchange refuses everything until it is reopened", () => {
    const fs = new MemoryFileSystem();
    const ex = open(fs);
    ex.submit(buy(1, 100, 1));
    fs.failNextFsync = true;
    expect(() => ex.submit(buy(2, 100, 1))).toThrow("injected fsync failure");
    const log = fs.read(LOG);
    for (const work of [() => ex.submit(buy(3, 100, 1)), () => ex.snapshot(), () => ex.flush()]) {
      expect(work).toThrow("the exchange stopped after an error; open it again to recover");
    }
    expect(fs.read(LOG)).toBe(log);
    const again = open(fs); // the record of order 2 was written, so recovery applies it
    expect(again.current().lastSeq).toBe(2);
    expect(again.submit(buy(3, 100, 1)).event.seq).toBe(3);
  });

  it("a failed snapshot stops the exchange too", () => {
    const fs = new MemoryFileSystem();
    const ex = open(fs);
    ex.submit(buy(1, 100, 1));
    fs.failNextFsync = true;
    expect(() => ex.snapshot()).toThrow("injected fsync failure");
    expect(() => ex.submit(buy(2, 100, 1))).toThrow("the exchange stopped after an error");
  });

  it("a snapshot beyond a cut log is set aside for good, so it can't come back when the log has grown past it", () => {
    const fs = new MemoryFileSystem();
    const first = open(fs, { ...perEvent, snapshotEvery: 2 });
    first.submit(buy(1, 100, 1));
    first.submit(buy(2, 101, 2)); // writes snapshot 2
    fs.corrupt(LOG, 10, "#"); // the log is cut to nothing, so event 2 will be another one
    const second = open(fs, { ...perEvent, acceptLoss: true });
    expect(second.recovered.skippedSnapshots).toEqual([`${snapshotName(2)}: lastSeq 2 is beyond the log (0 events)`]);
    second.submit(buy(3, 90, 3));
    second.submit(buy(4, 91, 4));
    fs.crash();
    expect(fs.list(DIR)).toEqual(["log.cut-000000000001", LOG_NAME, `${snapshotName(2)}.stale`]);
    const r = recover(fs, DIR);
    expect(r.from).toBe("empty");
    expect(stateHash(r.state)).toBe(stateHash(second.current()));
  });

  it("a damaged snapshot beyond the log is set aside as well, and without a log every snapshot is", () => {
    const { fs } = runDurable([buy(1, 100, 1), buy(2, 100, 1), buy(3, 100, 1)], { snapshotEvery: 1 });
    fs.corrupt(`${DIR}/${snapshotName(3)}`, 40, "#");
    fs.truncate(LOG, (fs.read(LOG) as string).indexOf("\n") + 1);
    expect(recoverAnyway(fs).from).toBe(snapshotName(1));
    expect(listSnapshots(fs, DIR)).toEqual([snapshotName(1)]);
    fs.remove(LOG);
    expect(recoverAnyway(fs).state.lastSeq).toBe(0);
    fs.crash();
    expect(listSnapshots(fs, DIR)).toEqual([]);
  });

  it("batch(3): events that a restart brought back are durable, so the next power cut loses at most 2", () => {
    const fs = new MemoryFileSystem();
    for (const c of [buy(1, 100, 1), buy(2, 100, 1)]) open(fs, batch3).submit(c); // each process dies after one event
    expect(survivors(fs)).toBe(1);
    const ex = open(fs, batch3);
    expect(survivors(fs)).toBe(2);
    ex.submit(buy(3, 100, 1));
    ex.submit(buy(4, 100, 1));
    expect(survivors(fs)).toBe(2);
  });

  it("a snapshot right after a restart is not ahead of the durable log", () => {
    const fs = new MemoryFileSystem();
    open(fs, { durability: { kind: "none" } }).submit(buy(1, 100, 1));
    open(fs, { durability: { kind: "none" } }).snapshot();
    fs.crash();
    expect([scanLog(fs.read(LOG) as string).events.length, listSnapshots(fs, DIR)]).toEqual([1, [snapshotName(1)]]);
  });

  it("the log's own name is durable even if the process that created it died before the directory fsync", () => {
    const fs = new MemoryFileSystem();
    fs.create(LOG); // died here
    const ex = open(fs);
    ex.submit(buy(1, 100, 1));
    expect(survivors(fs)).toBe(1);
  });

  it("recovering a directory that does not exist writes nothing", () => {
    const fs = new MemoryFileSystem();
    fs.failNextFsync = true; // any fsync would throw
    expect(recover(fs, DIR)).toMatchObject({ from: "empty", replayed: 0, truncatedChars: 0, skippedSnapshots: [] });
    expect(fs.list(DIR)).toEqual([]);
  });

  it("a snapshot with a changed owner or filled quantity is rejected; an unknown field is rejected", () => {
    const { ex } = runDurable([sell(1, 100, 5, "P1"), buy(2, 100, 2, "P2")]);
    const text = encodeSnapshot(ex.current());
    expect(text).toContain('"owners":[[1,"P1"],[2,"P2"]],"filled":[[1,2]]');
    const mismatch = { ok: false, error: "detailsHash does not match owners and filled" };
    expect(decodeSnapshot(text.replace('[[1,"P1"]', '[[1,"Q1"]'))).toEqual(mismatch);
    expect(decodeSnapshot(text.replace("[[1,2]]", "[[1,3]]"))).toEqual(mismatch);
    expect(decodeSnapshot(text.replace("detailsHash", "detailsHasi"))).toEqual({ ok: false, error: "unexpected field(s): detailsHasi" });
    expect(decodeSnapshot(text.replace('{"v":1', '{"v":1,"a":0,"b":0'))).toEqual({ ok: false, error: "unexpected field(s): a, b" });
  });

  it("a snapshot from before D50, without detailsHash, still loads", () => {
    const { fs, ex, hashes } = runDurable([sell(1, 100, 5, "P1"), buy(2, 100, 2, "P2")]);
    const { detailsHash, ...old } = JSON.parse(encodeSnapshot(ex.current())) as Record<string, unknown>;
    expect(detailsHash).toMatch(/^[0-9a-f]{64}$/);
    fs.create(`${DIR}/${snapshotName(2)}`);
    fs.append(`${DIR}/${snapshotName(2)}`, JSON.stringify(old));
    const r = recover(fs, DIR);
    expect([r.from, r.replayed, stateHash(r.state)]).toEqual([snapshotName(2), 0, hashes[2]]);
  });

  it("only names of exactly the snapshot form are listed", () => {
    const fs = new MemoryFileSystem();
    for (const n of [`old-${snapshotName(9)}`, `${snapshotName(8)}.stale`, snapshotName(7), "snap-1.json"]) fs.create(`${DIR}/${n}`);
    expect(listSnapshots(fs, DIR)).toEqual([snapshotName(7)]);
    expect(snapshotSeq(snapshotName(120))).toBe(120);
  });

  it("a snapshot whose content is from another seq than its name says is skipped", () => {
    const { fs } = runDurable([buy(1, 100, 1), buy(2, 100, 1), buy(3, 100, 1)], { snapshotEvery: 2 });
    fs.rename(`${DIR}/${snapshotName(2)}`, `${DIR}/${snapshotName(3)}`);
    const r = recover(fs, DIR);
    expect([r.from, r.state.lastSeq, r.skippedSnapshots]).toEqual(["empty", 3, [`${snapshotName(3)}: holds lastSeq 2`]]);
  });
});

describe("a log that a newer version has written (D59)", () => {
  /** The line with another body, and the checksum that belongs to it. */
  const changed = (line: string, change: (body: string) => string): string => {
    const body = change(line.replace(/,"crc":"\w{8}"\}$/, "}"));
    return `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
  };
  const files = contents;
  /** A log of five events with snapshots after 2 and 4, and with another line in place of record 3. */
  const withThird = (change: (line: string) => string) => {
    const run = runDurable([buy(1, 100, 1), buy(2, 100, 1), buy(3, 100, 1), buy(4, 100, 1), cancel(1)], { snapshotEvery: 2 });
    const lines = (run.fs.read(LOG) as string).split("\n");
    run.fs.truncate(LOG, 0);
    run.fs.append(LOG, lines.map((l, i) => (i === 2 ? change(l) : l)).join("\n"));
    return run;
  };

  it("recovery refuses it and changes no file, whatever is new about the record", () => {
    const news: [string, (body: string) => string, string][] = [
      ["version", (b) => b.replace('"v":3', '"v":4'), "unsupported log version 4"],
      ["field", (b) => b.replace('"command"', '"note":"x","command"'), "unexpected field(s): note"],
      ["command", (b) => b.replace("NewLimit", "NewStop"), 'command: unknown type "NewStop"'],
      ["field of a command", (b) => b.replace('"qty":1', '"qty":1,"hidden":true'), "command: unexpected field(s): hidden"],
      ["value", (b) => b.replace('"qty":1', '"qty":0'), "command: invalid qty: 0 (must be a positive integer)"],
    ];
    for (const [what, change, reason] of news) {
      const { fs } = withThird((l) => changed(l, change));
      const before = files(fs);
      fs.failNextFsync = true; // it does not even get to an fsync
      for (const open of [() => recover(fs, DIR), () => DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "per-event" } })]) {
        expect(open, what).toThrow(UnknownRecordError);
        expect(open, what).toThrow(`${LOG}, record 3: ${reason}. The checksum of this record is right, so it is not damaged: a newer version of this program has written it. No file was changed.`);
      }
      expect(files(fs), what).toEqual(before);
    }
  });

  it("damage is still cut: a wrong checksum, no checksum, a record out of order", () => {
    for (const damage of [
      (l: string) => changed(l, (b) => b.replace('"v":3', '"v":4')).replace('"ts"', '"tz"'),
      (l: string) => l.replace(/,"crc":"\w{8}"\}$/, ',"note":"x"}').replace('"v":3', '"v":2'),
      (l: string) => changed(l, (b) => b.replace('"seq":3', '"seq":4')),
    ]) {
      const { fs, hashes } = withThird(damage);
      expect(expectPrefix(fs, hashes)).toBe(2);
      expect((fs.read(LOG) as string).split("\n")).toHaveLength(3); // two records and the end of the second one
    }
  });
});

describe("fault injection (properties, D41)", { timeout: 600_000 }, () => {
  it("truncating the log at every offset recovers exactly the state of a prefix", () => {
    checkCommands(
      engineCommandsArb(25, true),
      (cmds) => {
        const { fs, hashes } = runDurable(cmds, { snapshotEvery: 7 });
        const len = (fs.read(LOG) as string).length;
        for (let at = 0; at <= len; at++) {
          const c = fs.copy();
          c.truncate(LOG, at);
          expectPrefix(c, hashes);
        }
      },
      params(15),
    );
  });

  it("corrupting one character of the log or of a snapshot (seeded offsets) recovers a prefix", () => {
    fc.assert(
      fc.property(engineCommandsArb(40, true), fc.array(fc.nat(), { minLength: 20, maxLength: 20 }), fc.boolean(), (cmds, offsets, inSnapshot) => {
        const { fs, hashes } = runDurable(cmds, { snapshotEvery: 5 });
        const snaps = listSnapshots(fs, DIR);
        const target = inSnapshot && snaps.length > 0 ? `${DIR}/${snaps[0]}` : LOG;
        const len = (fs.read(target) as string).length;
        for (const o of offsets) {
          const c = fs.copy();
          c.corrupt(target, o % Math.max(1, len), "\u0007");
          expectPrefix(c, hashes);
        }
      }),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 40) },
    );
  });

  it("a crash loses at most what the durability policy allows", () => {
    fc.assert(
      fc.property(engineCommandsArb(30), fc.constantFrom<"none" | "per-event" | number>("none", "per-event", 2, 5), fc.nat(), (cmds, policy, cut) => {
        const { fs, hashes } = runDurable(cmds, { durability: policy, snapshotEvery: 4 });
        fs.crash((_path, unsynced) => cut % (unsynced + 1)); // a torn tail of random length survives
        const k = expectPrefix(fs, hashes);
        const n = cmds.length;
        // per-event: nothing acknowledged is lost. batch(N): at most the last N-1. Snapshots flush the log too.
        const lastSnapshot = Math.floor(n / 4) * 4;
        if (policy === "per-event") expect(k).toBe(n);
        // (a snapshot flush resets the batch count, so sync points are not multiples of N; the bound is "at most N-1 unsynced")
        if (typeof policy === "number") expect(k).toBeGreaterThanOrEqual(Math.max(n - (policy - 1), lastSnapshot));
        if (policy === "none") expect(k).toBeGreaterThanOrEqual(lastSnapshot);
      }),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 100) },
    );
  });

  it("recovery never throws, whatever bytes the log holds", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (junk) => {
        const fs = new MemoryFileSystem();
        fs.create(LOG);
        fs.append(LOG, junk);
        const r = recover(fs, DIR);
        expect(r.state.lastSeq).toBe(r.events.length);
      }),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 200) },
    );
  });

  it("recovery refuses only a whole record that it does not know, and then it changes nothing (D59)", () => {
    const whole = fc.dictionary(fc.string(), fc.jsonValue()).map((o) => JSON.stringify(o)).map((body) => `${body.slice(0, -1)},"crc":"${crc32(body)}"}`);
    const damaged = fc.oneof(fc.string(), whole.map((l) => l.replace(/"\}$/, 'x"}')), whole.map((l) => l.slice(0, -1))).map((l) => l.replaceAll("\n", ""));
    const line = fc.oneof(whole.map((text) => ({ text, isWhole: true })), damaged.map((text) => ({ text, isWhole: false })));
    fc.assert(
      fc.property(engineCommandsArb(12), fc.nat(), line, (cmds, place, { text, isWhole }) => {
        const { fs, hashes } = runDurable(cmds, { snapshotEvery: 3 });
        const lines = (fs.read(LOG) as string).split("\n");
        const at = place % lines.length;
        fs.truncate(LOG, 0);
        fs.append(LOG, [...lines.slice(0, at), text, ...lines.slice(at)].join("\n") + "\n");
        const files = () => fs.list(DIR).map((name) => [name, fs.read(`${DIR}/${name}`)]);
        const before = files();
        if (isWhole) {
          expect(() => recover(fs, DIR)).toThrow(UnknownRecordError);
          expect(files()).toEqual(before);
        } else {
          expect(expectPrefix(fs, hashes)).toBe(at);
        }
      }),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 200) },
    );
  });
});
