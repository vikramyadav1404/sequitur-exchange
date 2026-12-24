// Snapshots of a market that gets older and older (D69): how often, in which format, and the marks between them.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DurableExchange, type DurableOptions } from "../../src/exchange/durableExchange.js";
import { initialState } from "../../src/engine/engine.js";
import { scanLog } from "../../src/log/eventLog.js";
import { replayEvents, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { randomCommands } from "../../src/sim/logText.js";
import { MemoryFileSystem, textFile } from "../../src/storage/fs.js";
import { largeSnapshot, readLargeSnapshot } from "../../src/storage/largeSnapshot.js";
import { PIECE } from "../../src/storage/logFile.js";
import { DamagedLogError, LOG_NAME, recover } from "../../src/storage/recovery.js";
import { encodeSnapshot, LARGE, listMarks, listSnapshots, markName, readSnapshot, snapshotName, writeSnapshot } from "../../src/storage/snapshot.js";
import type { EngineCommand, OrderId, ParticipantId, SeqNo } from "../../src/domain/types.js";
import { iocBuy } from "../support/builders.js";

const DIR = "data";
const LOG = `${DIR}/${LOG_NAME}`;
const open = (fs: MemoryFileSystem, more: Partial<DurableOptions> = {}) =>
  DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" }, snapshotEvery: 10, snapshotGrowth: 0.5, ...more });
function market(n: number, more: Partial<DurableOptions> = {}, seed = 5, wanted: (c: EngineCommand) => boolean = () => true): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  const ex = open(fs, more);
  for (const c of randomCommands(seed, n).filter(wanted)) ex.submit(c);
  return fs;
}
const text = (fs: MemoryFileSystem, name = LOG_NAME) => fs.read(`${DIR}/${name}`) as string;
const contents = (fs: MemoryFileSystem) => fs.list(DIR).map((name) => [name, text(fs, name)]);
const cutLog = (fs: MemoryFileSystem, events: number) => fs.truncate(LOG, text(fs).split("\n").slice(0, events).join("\n").length + 1);

describe("how often", () => {
  it("a snapshot is written when the log has grown by a share of itself; in between a mark moves along", () => {
    const fs = market(105);
    expect(listSnapshots(fs, DIR)).toEqual([80, 50, 30, 20, 10].map(snapshotName)); // each one at least 1.5 times as far as the one before
    expect(listMarks(fs, DIR)).toEqual([markName(100)]);
  });

  it("all snapshots together stay in proportion to the last one", () => {
    // In each format. With a position limit in the middle (D73) the later ones would be in the other format. That one is shorter, but
    // it has more that does not grow with the market.
    for (const [fs, times] of [[market(3_000, {}, 5, (c) => c.type !== "ConfigSet"), 4], [market(3_000, { largeSnapshots: 1 }), 5]] as const) {
      const sizes = listSnapshots(fs, DIR).map((name) => text(fs, name).length);
      expect(sizes.reduce((a, b) => a + b)).toBeLessThan(times * (sizes[0] as number));
    }
    expect(market(3_000, { snapshotGrowth: undefined }).list(DIR).length).toBe(301); // as before without the option
  });

  it("goes on in the same way after a restart, from the snapshot that was used", () => {
    const fs = new MemoryFileSystem();
    for (const c of randomCommands(5, 105)) open(fs).submit(c);
    expect(contents(fs).map(([name]) => name)).toEqual(contents(market(105)).map(([name]) => name));
  });
});

describe("a mark", () => {
  it("shows that the end of the log is gone, as a snapshot does, and nothing is changed", () => {
    const fs = market(95);
    expect([listMarks(fs, DIR), listSnapshots(fs, DIR)[0]]).toEqual([[markName(90)], snapshotName(80)]);
    cutLog(fs, 89);
    const before = contents(fs);
    expect(() => recover(fs, DIR)).toThrow(DamagedLogError);
    expect(() => recover(fs, DIR)).toThrow(`${LOG} ends after event 89. No file was changed.\n  ${markName(90)} was written after event 90, so the log had at least that many.`);
    expect(contents(fs)).toEqual(before);

    const r = recover(fs, DIR, { acceptLoss: true });
    expect([r.state.lastSeq, r.from, r.skippedSnapshots]).toEqual([89, snapshotName(80), [`${markName(90)}: lastSeq 90 is beyond the log (89 events)`]]);
    expect(fs.list(DIR).filter((n) => n.startsWith("log."))).toEqual([`${markName(90)}.stale`, LOG_NAME]);
    expect(recover(fs, DIR).state.lastSeq).toBe(89); // and that is all: the next start is an ordinary one
    const ex = open(fs);
    for (const c of randomCommands(6, 1)) ex.submit(c);
    expect(listMarks(fs, DIR)).toEqual(ex.hasSnapshot() ? [] : [markName(90)]);
  });

  it("counts together with the snapshots: the message names whichever tells of more events", () => {
    const fs = market(95);
    cutLog(fs, 70);
    expect(() => recover(fs, DIR)).toThrow(`${markName(90)} was written after event 90`);
    expect(() => recover(fs, DIR)).toThrow(`${snapshotName(80)} is good and has the state after event 80.`);
    const r = recover(fs, DIR, { acceptLoss: true });
    expect(r.skippedSnapshots).toEqual([markName(90), snapshotName(80)].map((name) => `${name}: lastSeq ${name === markName(90) ? 90 : 80} is beyond the log (70 events)`));
    const older = market(79);
    expect(listMarks(older, DIR)).toEqual([markName(70)]);
    cutLog(older, 40);
    expect(() => recover(older, DIR)).toThrow(`${markName(70)} was written after event 70`);
  });

  it("says nothing about a log that has as many events, or more", () => {
    const fs = market(95);
    for (const n of [95, 91, 90]) {
      cutLog(fs, n);
      expect(recover(fs, DIR).skippedSnapshots).toEqual([]);
    }
  });

  it("comes after the flush of the log, and its name is durable at once", () => {
    const fs = market(95);
    fs.crash();
    expect(listMarks(fs, DIR)).toEqual([markName(90)]);
    expect(recover(fs, DIR).state.lastSeq).toBe(90);
  });

  it("a failed fsync stops the exchange, as everywhere", () => {
    const fs = market(89);
    const ex = open(fs);
    fs.failNextFsync = true;
    expect(() => ex.submit(iocBuy(9_999, 1, 1))).toThrow("injected fsync failure");
    expect(() => ex.submit(iocBuy(9_998, 1, 1))).toThrow("the exchange stopped after an error");
  });
});

describe("the format for large states", () => {
  const stateOf = (seed: number, n: number) => replayEvents(randomCommands(seed, n).map((command, i) => ({ seq: (i + 1) as SeqNo, ts: 0, command })), { checkpointEvery: 1e9 }).state;
  const write = (state: Parameters<typeof writeSnapshot>[2], sum?: string) => {
    const fs = new MemoryFileSystem();
    return { fs, path: `d/${writeSnapshot(fs, "d", state, sum, 0)}` };
  };

  it("holds everything that the usual one holds, for every phase, limit and kind of order", () => {
    const phases = new Set<string>();
    for (let seed = 1; seed <= 150; seed++) {
      const state = stateOf(seed, (seed * 7) % 200);
      const sum = seed % 2 === 0 ? "0123abcd" : undefined;
      const { fs, path } = write(state, sum);
      expect(fs.read(path)).toMatch(/^\{"v":2,/);
      const r = readSnapshot(fs, path);
      if (!r.ok) throw new Error(r.error);
      expect(r.value.log).toBe(sum);
      expect(encodeSnapshot(r.value.state)).toBe(encodeSnapshot(state));
      phases.add(state.phase.kind);
    }
    expect([...phases].sort()).toEqual(["Closed", "ClosingAuction", "Continuous", "PreOpen"]);
  });

  it("is readable, line by line", () => {
    const fs = market(12, { largeSnapshots: 0 }, 8);
    expect(text(fs, snapshotName(10))).toMatchInlineSnapshot(`
      "{"v":2,"lastSeq":10,"hash":"9ab01bf4484547ff7f294d5fb5d69a7a001a1297c11dcc826acf31f408dfb446","log":"1cb20284","risk":{"config":[null,null,null,[]],"positions":[],"lastTradePrice":null},"phase":["Continuous"],"names":["P4","P3","P1"]}
      {"ids":[1,0,1,1,1,1,1,1,1,2,2,1]}
      {"Buy":[[105,5,18,2,0,0],[103,3,24,1,0,0],[100,1,3,0,0,1],[100,4,21,1,0,0],[96,2,30,1,0,0]]}
      {"end":"65fba8e184db7d16fa8127cbe0b0ba346832b47bfe22c12740219a8c285c5532"}
      "
    `);
  });

  it("a changed byte, a missing line or a missing end is noticed, wherever it is", () => {
    const { fs, path } = write(stateOf(3, 120), "0123abcd");
    const good = fs.read(path) as string;
    for (let at = 0; at < good.length; at++) {
      const copy = fs.copy();
      copy.corrupt(path, at, String.fromCharCode(good.charCodeAt(at) ^ (1 << at % 7)));
      expect(readSnapshot(copy, path).ok, `character ${at}`).toBe(false);
      if (at % 5 !== 0) continue;
      copy.create(path);
      copy.append(path, good.slice(0, at));
      expect(readSnapshot(copy, path).ok, `only ${at} characters`).toBe(false);
    }
    const lines = good.split("\n");
    for (let i = 0; i < lines.length - 1; i++) {
      const copy = fs.copy();
      copy.create(path);
      copy.append(path, lines.filter((_, k) => k !== i).join("\n"));
      expect(readSnapshot(copy, path).ok, `without line ${i + 1}`).toBe(false);
    }
  });

  it("says what is wrong with a file that is not one whole snapshot of one state", () => {
    const { fs, path } = write(stateOf(3, 120));
    const good = fs.read(path) as string;
    const problem = (text: string): string => {
      fs.create(path);
      fs.append(path, text);
      const r = readSnapshot(fs, path);
      return r.ok ? "good" : r.error;
    };
    const notWhole = "it is not complete, or not only one snapshot";
    const [head = "", ...rest] = good.trimEnd().split("\n");
    const end = (lines: string[]) => `${lines.map((l) => `${l}\n`).join("")}{"end":"${createHash("sha256").update(lines.map((l) => `${l}\n`).join("")).digest("hex")}"}\n`;
    expect(end([head, ...rest.slice(0, -1)])).toBe(good);
    expect([good, good.slice(0, -1), `${good}x`, `${good}x\n`, good + good, `${head}\n`, good.slice(0, good.lastIndexOf('{"end"'))].map(problem)).toEqual(["good", ...new Array<string>(6).fill(notWhole)]);
    expect(problem(good.replace('"qty"', "").replace(/"names":\["P/, '"names":["Q'))).toBe("the checksum at its end does not match");
    expect(problem(end([head.replace(/"hash":"./, '"hash":"x'), ...rest.slice(0, -1)]))).toBe("restored state hashes differently");
    expect(problem(`${head}\n${"\0".repeat(2_000_000)}\n${good}`)).toBe(notWhole);
  });

  it("is given piece by piece, and no piece is much longer than one that is read", () => {
    const template = iocBuy(1, 5, 1);
    const state = initialState();
    for (let i = 1; i <= 600_000; i++) state.book.apply({ ...template, orderId: i as OrderId } as typeof template);
    const pieces: string[] = [];
    largeSnapshot(state, undefined, (piece) => pieces.push(piece));
    expect(pieces.length).toBeGreaterThan(3);
    for (const p of pieces) expect(p.length).toBeLessThan(PIECE + 20_000);
    for (const p of pieces.slice(0, -2)) expect(p.length).toBeGreaterThanOrEqual(PIECE);
    const r = readLargeSnapshot(textFile(pieces.join("")));
    expect(r.ok && stateHash(r.value.state)).toBe(stateHash(state));
  });

  it("is used from LARGE ids and orders on, over many lines, and recovery starts from it", () => {
    const fs = new MemoryFileSystem();
    const ex = open(fs, { snapshotEvery: 1_000_000 });
    const template = iocBuy(1, 5, 1);
    if (template.type !== "NewIOC") throw new Error();
    for (let i = 1; i < LARGE; i++) ex.submit({ ...template, orderId: (i * 3) as OrderId, participant: `P${i % 5}` as ParticipantId });
    expect(text(fs, ex.snapshot())).toMatch(/^\{"v":1,/);
    ex.submit({ ...template, orderId: (LARGE * 3) as OrderId, type: "NewLimit" });
    const name = ex.snapshot();
    expect(text(fs, name).split("\n").length).toBeGreaterThan(60);
    const r = recover(fs, DIR);
    expect([r.from, r.replayed, stateHash(r.state)]).toEqual([name, 0, stateHash(ex.current())]);
    expect([r.state.book.ownerOf(33 as OrderId), r.state.book.ownerOf(34 as OrderId)]).toEqual(["P1", undefined]);
  });

  it("an empty state, and one that is only a config, are fine, too", () => {
    const { fs, path } = write(initialState());
    expect(readSnapshot(fs, path).ok).toBe(true);
    expect(scanLog("").events).toEqual([]);
  });
});
