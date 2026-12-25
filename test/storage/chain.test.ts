// Is this still the log that was written (D97)? Somebody changes the log and makes all of its checksums right again; the next start has to notice it. And
// nothing that happens by itself, like a crash, may ever look like that.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { EngineCommand, ParticipantId, SequencedEvent } from "../../src/domain/types.js";
import { DurableExchange, SEAL_EVERY, type DurableOptions } from "../../src/exchange/durableExchange.js";
import { encodeEvent, encodeEventV2, parseLog } from "../../src/log/eventLog.js";
import { stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { Rand } from "../../src/sim/rand.js";
import { CHAIN_NAME, ChangedLogError, compare, encodeHead, readHeads } from "../../src/storage/chain.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { PIECE } from "../../src/storage/logFile.js";
import { DamagedLogError, LOG_NAME, recover } from "../../src/storage/recovery.js";
import { readText } from "../support/text.js";
import { buy, cancel, sell } from "../support/builders.js";
import { M, three } from "../support/machines.js";

const DIR = "data";
const LOG = `${DIR}/${LOG_NAME}`;
const CHAIN = `${DIR}/${CHAIN_NAME}`;
const PER_EVENT: DurableOptions = { durability: { kind: "per-event" }, chain: true };

const open = (fs: MemoryFileSystem, more: Partial<DurableOptions> = {}) => DurableExchange.open(fs, DIR, new FakeClock(1_000, 7), { ...PER_EVENT, ...more });
const command = (i: number): EngineCommand => (i % 7 === 0 ? cancel(i - 1) : i % 2 === 0 ? buy(i, 100 - (i % 5), i, "Asha" as ParticipantId) : sell(i, 101 + (i % 5), i, "Ravi" as ParticipantId));
/** A market with so many events. */
function market(n: number, more: Partial<DurableOptions> & { readonly closed?: boolean } = {}, fs = new MemoryFileSystem()): MemoryFileSystem {
  const { closed = true, ...options } = more;
  const ex = open(fs, options);
  for (let i = ex.current().lastSeq + 1; i <= n; i++) ex.submit(command(i));
  if (closed) ex.close();
  return fs;
}
const put = (fs: MemoryFileSystem, path: string, text: string): void => (fs.create(path), fs.append(path, text), fs.fsync(path));
const linesOf = (fs: MemoryFileSystem): string[] => (fs.read(LOG) as string).trimEnd().split("\n");
/** What a forger does: he changes the events, numbers them again, and gives each one a new checksum. */
function forge(fs: MemoryFileSystem, change: (events: SequencedEvent[]) => SequencedEvent[]): void {
  const events = parseLog(fs.read(LOG) as string);
  if (!events.ok) throw new Error("no log");
  put(fs, LOG, change([...events.value]).map((e, i) => `${encodeEvent({ ...e, seq: (i + 1) as SequencedEvent["seq"] })}\n`).join(""));
}
const files = (fs: MemoryFileSystem) => fs.list(DIR).map((name) => [name, fs.read(`${DIR}/${name}`)]);
/** Opening it has to fail with this, and to change nothing. */
function refuses(fs: MemoryFileSystem, error: new () => Error, text: RegExp, more: Partial<DurableOptions> = {}): void {
  const before = files(fs);
  let message = "it was opened";
  try {
    open(fs, more);
  } catch (e) {
    if (!(e instanceof error)) throw e;
    message = e.message;
  }
  expect(message).toMatch(text);
  expect(files(fs)).toEqual(before);
}
const withQty = (e: SequencedEvent, qty: number): SequencedEvent => ({ ...e, command: { ...e.command, qty } as EngineCommand });

const FORGERIES: Record<string, (events: SequencedEvent[]) => SequencedEvent[]> = {
  "one quantity": (all) => all.map((e, i) => (i === 9 ? withQty(e, 90) : e)),
  "one time": (all) => all.map((e, i) => (i === 9 ? { ...e, ts: e.ts + 1 } : e)),
  "an event taken out": (all) => all.filter((_, i) => i !== 9),
  "an event put in": (all) => [...all.slice(0, 9), withQty({ ...(all[9] as SequencedEvent), command: { ...buy(99, 97, 1) } }, 3), ...all.slice(9)],
  "two events exchanged": (all) => [...all.slice(0, 9), all[10] as SequencedEvent, all[9] as SequencedEvent, ...all.slice(11)],
};

describe("a log that somebody has changed, with all checksums right", () => {
  for (const [what, change] of Object.entries(FORGERIES)) {
    it.each([undefined, 15])(`${what} is noticed (a snapshot every %s events)`, (snapshotEvery) => {
      const fs = market(40, { sealEvery: 5, ...(snapshotEvery === undefined ? {} : { snapshotEvery }) });
      forge(fs, change);
      expect(parseLog(fs.read(LOG) as string).ok).toBe(true); // every record is as it should be
      refuses(fs, ChangedLogError, /^data\/log\.ndjson is not as it was written: something between event (6 and event 10|11 and event 15) is different\. No file was changed\.\n/);
      expect(() => recover(fs, DIR, { acceptLoss: true })).toThrow(ChangedLogError); // this is no loss that somebody could accept
    });
  }

  it("the end cut off is noticed, and there somebody can accept the loss: the heads before it still count, and the old file is kept", () => {
    const fs = market(40, { sealEvery: 5 });
    const [log, chain] = [fs.read(LOG) as string, fs.read(CHAIN)];
    forge(fs, (all) => all.slice(0, -5));
    refuses(fs, DamagedLogError, /ends after event 35\. No file was changed\.\n {2}log\.chain was written until event 40, so the log had at least that many\.\n/);
    const ex = open(fs, { acceptLoss: true });
    expect([ex.current().lastSeq, ex.chainNews, fs.read(`${CHAIN}.stale`)]).toEqual([35, { newAfter: undefined, unreadable: 0 }, chain]);
    expect(readHeads(fs, DIR)?.heads.map((h) => h.seq)).toEqual([5, 10, 15, 20, 25, 30, 35]);
    for (let i = 36; i <= 44; i++) ex.submit(buy(100 + i, 90, 1)); // another history
    ex.close();
    expect(open(fs).current().lastSeq).toBe(44);
    forge(fs, (all) => all.map((e, i) => (i === 2 ? withQty(e, 90) : e)));
    refuses(fs, ChangedLogError, /between event 1 and event 5 is different/);
    expect((fs.read(LOG) as string).length).toBeGreaterThan(log.length);
  });

  it("more events at the end are noticed if the market was closed", () => {
    const fs = market(40);
    forge(fs, (all) => [...all, { ...(all[0] as SequencedEvent), command: buy(99, 97, 1) }]);
    refuses(fs, ChangedLogError, /has 41 events, but the market was closed after event 40: the others are not from this program/);
  });

  it("wherever it is and whatever it is (fixed seeds)", () => {
    const base = market(60, { sealEvery: 7, snapshotEvery: 20 });
    const good = files(base);
    for (let seed = 1; seed <= 300; seed++) {
      const rand = new Rand(seed);
      const fs = new MemoryFileSystem();
      for (const [name, text] of good) put(fs, `${DIR}/${name}`, text as string);
      const [at, other] = [rand.int(0, 59), rand.int(0, 59)];
      const kind = rand.pick(["change", "take out", "put in", "exchange", "cut off"] as const);
      forge(fs, (all) => {
        const e = all[at] as SequencedEvent;
        if (kind === "change") all[at] = { ...e, ts: e.ts + rand.int(1, 5) };
        if (kind === "take out") all.splice(at, 1);
        if (kind === "put in") all.splice(at, 0, { ...e, command: buy(1_000 + seed, 50, 1) });
        if (kind === "exchange") [all[at], all[other]] = [all[other] as SequencedEvent, e];
        return kind === "cut off" ? all.slice(0, at) : all;
      });
      const isSame = kind === "exchange" && at === other;
      let refused = false;
      try {
        open(fs);
      } catch (e) {
        if (!(e instanceof ChangedLogError || e instanceof DamagedLogError)) throw e;
        refused = true;
      }
      expect(refused, `seed ${seed}: ${kind} at ${at + 1}`).toBe(!isSame);
    }
  });
});

describe("what the chain can't do", () => {
  it("whoever makes a new one for his log is not noticed by a start, but by somebody who has kept a head in another place", () => {
    const fs = market(40);
    const kept = readHeads(fs, DIR)?.heads.at(-1)?.head as string;
    forge(fs, FORGERIES["one quantity"] as never);
    const text = fs.read(LOG) as string;
    const own = createHash("sha256").update(text).digest("hex");
    put(fs, CHAIN, `${encodeHead({ seq: 40, bytes: text.length, head: own, end: true })}\n`);
    expect(open(fs).current().lastSeq).toBe(40);
    expect(compare(fs, LOG, text.length, 40, [{ seq: 40, bytes: text.length, head: kept }]).wrong).toEqual({ after: 0, upTo: 40 });
  });

  it("whoever takes it away is not refused, but the start says that there was none", () => {
    const fs = market(40);
    fs.remove(CHAIN);
    forge(fs, FORGERIES["one quantity"] as never);
    const ex = open(fs);
    expect([ex.chainNews, readHeads(fs, DIR)?.heads.map((h) => h.seq)]).toEqual([{ newAfter: 40, unreadable: 0 }, [40]]);
  });

  it("after a kill the events behind the last head have none; from the next start on they have one", () => {
    const fs = market(38, { closed: false, sealEvery: 10 });
    expect(readHeads(fs, DIR)?.heads.map((h) => h.seq)).toEqual([10, 20, 30]);
    const ex = open(fs, { sealEvery: 10 });
    expect([ex.chainNews, readHeads(fs, DIR)?.heads.map((h) => h.seq)]).toEqual([{ newAfter: undefined, unreadable: 0 }, [10, 20, 30, 38]]);
    forge(fs, (all) => all.map((e, i) => (i === 37 ? { ...e, ts: 5 } : e)));
    refuses(fs, ChangedLogError, /between event 31 and event 38/);
  });
});

describe("the file", () => {
  it("has the SHA-256 of the log up to an event, so everybody can work it out with other tools", () => {
    const fs = market(25, { sealEvery: 10 });
    const chain = fs.read(CHAIN) as string;
    expect(chain).toMatch(/^(\{"seq":\d+,"bytes":\d+,"head":"[0-9a-f]{64}"(,"end":true)?,"crc":"[0-9a-f]{8}"\}\n){3}$/);
    for (const { seq, bytes, head } of readHeads(fs, DIR)?.heads ?? []) {
      const text = linesOf(fs).slice(0, seq).map((l) => `${l}\n`).join(""); // head -n <seq> log.ndjson | sha256sum
      expect([text.length, createHash("sha256").update(text).digest("hex")]).toEqual([bytes, head]);
    }
    expect(readHeads(fs, DIR)?.heads.map((h) => [h.seq, h.end])).toEqual([[10, false], [20, false], [25, true]]);
  });

  it("changes nothing about the log, the snapshots, the answers or the state", () => {
    const [plain, withChain] = [market(50, { chain: false, snapshotEvery: 20 }), market(50, { snapshotEvery: 20 })];
    expect(files(withChain).filter(([name]) => name !== CHAIN_NAME)).toEqual(files(plain));
    expect(stateHash(open(withChain).current())).toBe(stateHash(open(plain, { chain: false }).current()));
  });

  it("gets a head every hundred events, with every close, and when somebody asks for one and there is something new", () => {
    const fs = market(2 * SEAL_EVERY + 5, { closed: false });
    const seqs = () => readHeads(fs, DIR)?.heads.map((h) => h.seq);
    expect([SEAL_EVERY, seqs()]).toEqual([100, [100, 200]]);
    const ex = open(fs);
    expect(seqs()).toEqual([100, 200, 205]);
    ex.seal();
    ex.submit(buy(900, 90, 1));
    ex.seal();
    ex.seal();
    expect([seqs(), ex.head()]).toEqual([[100, 200, 205, 206], { seq: 206, bytes: (fs.read(LOG) as string).length, head: readHeads(fs, DIR)?.heads.at(-1)?.head }]);
    ex.close();
    ex.close();
    expect(seqs()).toEqual([100, 200, 205, 206, 206]);
    expect(() => ex.submit(buy(901, 90, 1))).toThrow("the exchange is closed");
  });

  it("many events that are written together get one head when they are on the disk", () => {
    const fs = new MemoryFileSystem();
    const ex = open(fs, { sealEvery: 10 });
    const events = Array.from({ length: 35 }, (_, i) => ({ seq: i + 1, ts: 5, command: command(i + 1) }) as SequencedEvent);
    ex.takeAll(() => events.forEach((e) => ex.take(e)));
    expect(readHeads(fs, DIR)?.heads.map((h) => h.seq)).toEqual([35]);
    ex.close();
    expect(open(fs).current().lastSeq).toBe(35);
  });

  it("never says more than what is on the disk, whatever the policy is, and orders no fsync of its own", () => {
    for (const durability of [{ kind: "none" }, { kind: "batch", every: 8 }] as const) {
      const [fs, plain] = [new MemoryFileSystem(), new MemoryFileSystem()];
      let syncs = 0;
      const fsync = fs.fsync.bind(fs);
      const ex = open(fs, { durability, sealEvery: 3 });
      fs.fsync = (path) => (syncs++, fsync(path));
      for (let i = 1; i <= 30; i++) ex.submit(command(i)), ex.seal();
      expect([durability.kind, readHeads(fs, DIR)?.heads.map((h) => h.seq), syncs]).toEqual([durability.kind, durability.kind === "none" ? [] : [8, 16, 24], durability.kind === "none" ? 0 : 3]);
      ex.flush();
      ex.seal();
      expect(readHeads(fs, DIR)?.heads.at(-1)?.seq).toBe(30);
      void plain;
    }
  });
});

describe("what happens by itself", () => {
  it("a power cut at any moment, also in the middle of a head or right after a start, never looks like a change (fixed seeds)", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = new Rand(seed);
      const fs = new MemoryFileSystem();
      let events = 0;
      for (let life = 0; life < 6; life++) {
        const ex = open(fs, { sealEvery: rand.int(1, 6), snapshotEvery: 9 });
        expect(ex.current().lastSeq, `seed ${seed}, life ${life}`).toBe(events);
        for (let k = rand.int(0, 9); k > 0; k--) ex.submit(buy(++events, 90, 1));
        if (rand.int(0, 3) === 0) ex.close();
        const keep = rand.pick([0, 0.3, 0.9, 1]);
        if (rand.int(0, 4) > 0) fs.crash((_path, unsynced) => Math.floor(unsynced * keep));
      }
    }
  });

  it("lines of the chain that can't be read are passed over, wherever they are; the others still count", () => {
    const fs = market(40, { sealEvery: 5, closed: false });
    const lines = (fs.read(CHAIN) as string).trimEnd().split("\n");
    for (const [what, text] of Object.entries({
      "cut short": `${lines.slice(0, 5).join("\n")}\n${(lines[5] as string).slice(0, 60)}`,
      zeros: `${lines.slice(0, 3).join("\n")}\n${"\0".repeat(400)}${lines.slice(6).join("\n")}\n`,
      "another digit": lines.map((l, i) => (i === 3 ? l.replace(/"head":"./, '"head":"x') : l)).join("\n") + "\n",
      "another number": lines.map((l, i) => (i === 3 ? l.replace('"seq":20', '"seq":21') : l)).join("\n") + "\n",
    })) {
      const copy = new MemoryFileSystem();
      put(copy, LOG, fs.read(LOG) as string);
      put(copy, CHAIN, text);
      const ex = open(copy, { sealEvery: 5 });
      expect([ex.current().lastSeq, ex.chainNews?.unreadable], what).toEqual([40, 1]);
      expect(readHeads(copy, DIR)?.heads.at(-1)?.seq, what).toBe(40);
      ex.submit(buy(900, 90, 1));
      ex.close();
      expect(readHeads(copy, DIR)?.heads.at(-1), what).toMatchObject({ seq: 41, end: true }); // and no line has got lost in the unreadable one
      forge(copy, (all) => all.map((e, i) => (i === 7 ? { ...e, ts: 5 } : e)));
      refuses(copy, ChangedLogError, /between event 6 and event 10/);
    }
  });

  it("what was closed is on the disk with its last head, whatever the policy is; and the file is there after a power cut", () => {
    for (const kind of ["per-event", "none"] as const) {
      const fs = market(5, { durability: { kind } });
      fs.crash((path, unsynced) => (path === CHAIN ? unsynced : 0));
      expect([open(fs).current().lastSeq, readHeads(fs, DIR)?.heads[0]?.end], kind).toEqual([5, true]);
    }
    const old = market(5, { chain: false });
    open(old);
    old.crash();
    expect(old.list(DIR)).toContain(CHAIN_NAME);
  });

  it("a close in the middle of the chain says nothing any more, also if the head behind it can't be read and somebody has accepted a loss", () => {
    const fs = market(10, { sealEvery: 5 });
    market(20, { sealEvery: 5, closed: false }, fs);
    const lines = (fs.read(CHAIN) as string).trimEnd().split("\n");
    expect(lines.map((l) => JSON.parse(l) as { seq: number; end?: true }).map((h) => [h.seq, h.end === true])).toEqual([[5, false], [10, false], [10, true], [10, false], [15, false], [20, false]]);
    put(fs, CHAIN, `${lines.filter((_, i) => i !== 3).join("\n")}\n`);
    expect(recover(fs, DIR).state.lastSeq).toBe(20);
    put(fs, LOG, `${linesOf(fs).slice(0, 12).join("\n")}\n`);
    expect(recover(fs, DIR, { acceptLoss: true }).state.lastSeq).toBe(12);
    expect(open(fs).current().lastSeq).toBe(12);
  });

  it("a write that was not finished behind the last head is cut off as always", () => {
    const fs = market(12, { closed: false, sealEvery: 5 });
    put(fs, LOG, `${fs.read(LOG)}${(linesOf(fs)[11] as string).replace('"seq":12', '"seq":13').slice(0, -30)}`);
    const ex = open(fs);
    expect([ex.current().lastSeq, ex.recovered.keptIn]).toEqual([12, "log.cut-000000000013"]);
  });

  it("if the disk is full when a head is written, the market stops as with every other write, and goes on after the next start", () => {
    const fs = new MemoryFileSystem();
    const ex = open(fs, { sealEvery: 3 });
    const append = fs.append.bind(fs);
    fs.append = (path, data, at) => {
      if (path === CHAIN) throw new Error("ENOSPC");
      append(path, data, at);
    };
    ex.submit(command(1)), ex.submit(command(2));
    expect(() => ex.submit(command(3))).toThrow("ENOSPC");
    expect(() => ex.submit(command(4))).toThrow("the exchange stopped after an error");
    fs.append = append;
    expect(open(fs).current().lastSeq).toBe(3);
  });
});

describe("logs that are older than the chain", () => {
  it.each(["market-before-refs", "market-before-d70", "market-before-d74", "market-before-d87", "market-before-d88", "market-before-d92"])("%s gets one, keeps every byte, and gives the same state", (name) => {
    const text = readText(`test/fixtures/${name}/log.ndjson`);
    const fs = new MemoryFileSystem();
    put(fs, LOG, text);
    const plain = recover(fs, DIR).state;
    const ex = open(fs);
    expect([fs.read(LOG), stateHash(ex.current())]).toEqual([text, stateHash(plain)]);
    expect(ex.chainNews?.newAfter).toBe(plain.lastSeq);
    ex.close();
    expect(readHeads(fs, DIR)?.heads.every((h) => h.seq === plain.lastSeq && h.head === createHash("sha256").update(text).digest("hex"))).toBe(true);
    expect(open(fs).chainNews).toEqual({ newAfter: undefined, unreadable: 0 });
  });

  it("the same for records of the older formats, without a checksum: there it is the only thing that finds a changed digit", () => {
    const fs = new MemoryFileSystem();
    const events = Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, ts: 5, command: command(i + 1) }) as SequencedEvent);
    put(fs, LOG, events.map((e) => `${encodeEventV2(e)}\n`).join(""));
    open(fs).close();
    const text = fs.read(LOG) as string;
    put(fs, LOG, text.replace('"qty":4', '"qty":9'));
    refuses(fs, ChangedLogError, /between event 1 and event 12/);
    put(fs, LOG, text);
    expect(open(fs).current().lastSeq).toBe(12);
  });

  it("a program that does not ask for a chain goes on with one that is there, and makes none if there is none", () => {
    const fs = market(5);
    const ex = open(fs, { chain: false });
    ex.submit(command(6));
    ex.close();
    expect(readHeads(fs, DIR)?.heads.at(-1)).toMatchObject({ seq: 6, end: true });
    expect(market(5, { chain: false }).list(DIR)).toEqual([LOG_NAME]);
  });
});

it("a log that is read in many pieces: heads in the middle of a piece, and at its edges", () => {
  const fs = new MemoryFileSystem();
  const text = "x".repeat(99).concat("\n").repeat(Math.ceil((2.5 * PIECE) / 100));
  put(fs, LOG, text);
  const at = [100, PIECE - 1, PIECE, PIECE + 1, 2 * PIECE, text.length];
  const heads = at.map((bytes, i) => ({ seq: i + 1, bytes, head: createHash("sha256").update(text.slice(0, bytes)).digest("hex") }));
  const right = compare(fs, LOG, text.length, 9, [...heads].reverse());
  expect([right.wrong, right.ahead, right.hash.digest("hex")]).toEqual([undefined, undefined, heads.at(-1)?.head]);
  expect(compare(fs, LOG, PIECE + 1, 4, heads)).toMatchObject({ wrong: undefined, ahead: { seq: 6 } });
  expect(compare(fs, LOG, text.length, 9, heads.map((h, i) => (i === 2 || i === 4 ? { ...h, head: "0".repeat(64) } : h))).wrong).toEqual({ after: 2, upTo: 3 });
});

describe("on three machines", () => {
  it("all have the same log and so the same head, whoever leads; a machine whose log somebody has changed does not start", () => {
    const [one, two, last] = three();
    for (let i = 0; i < 6; i++) one.order("Asha", { type: "NewLimit", side: "Buy", price: 90 + i, qty: 1 });
    for (const m of [two, last]) m.follow(one);
    expect(two.stand(last)).toBe(true);
    two.order("Ravi", { type: "NewLimit", side: "Sell", price: 90, qty: 2 });
    one.ledger.market.seal();
    one.restart();
    for (const m of [one, last]) m.follow(two);
    const heads = [one, two, last].map((m) => m.ledger.market.head());
    expect([heads[0]?.seq, new Set(heads.map((h) => JSON.stringify(h))).size]).toEqual([two.ledger.last(), 1]);

    last.ledger.market.seal();
    const log = `${M}/${LOG_NAME}`;
    const events = parseLog(last.fs.read(log) as string);
    if (!events.ok) throw new Error("no log");
    put(last.fs, log, events.value.map((e, i) => `${encodeEvent(i === 3 ? { ...e, ts: e.ts + 1 } : e)}\n`).join(""));
    expect(() => last.start()).toThrow(ChangedLogError);
  });
});
