// Orders that come at the same moment share one fsync (D98): --durability group.

import { describe, expect, it } from "vitest";
import { deskOf, MOST_TOGETHER } from "../../src/server/desk.js";
import { HOUSE, Market } from "../../src/server/market.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { DamagedLogError, recover } from "../../src/storage/recovery.js";
import type { Durability } from "../../src/log/eventLog.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { buy, DIR, join, ManualClock, sell, turns } from "../support/server.js";

const LOG = `${DIR}/log.ndjson`;
const PROOF = { token: undefined, operator: false };

/** Counts what goes to the disk with the log, and looks around at the moment of every fsync. */
class Disk extends MemoryFileSystem {
  fsyncs = 0;
  appends = 0;
  atFsync: () => void = () => {};
  override append(path: string, data: string, at?: number): void {
    if (path === LOG) this.appends++;
    super.append(path, data, at);
  }
  override fsync(path: string): void {
    if (path === LOG) {
      this.fsyncs++;
      this.atFsync();
    }
    super.fsync(path);
  }
}

function open(kind: "group" | "per-event" = "group", fs = new Disk()) {
  const durability: Durability = { kind };
  let n = 0; // the same pseudonyms every time, but not the same one for everybody
  const m = Market.open({ fs, dir: DIR, clock: new ManualClock(), makeKey: () => "key", durability, random: (below) => n++ % below });
  return { m, fs, desk: deskOf(m) };
}
const names = ["Asha", "Ravi", "Mina"];
/** Everybody has an order in the log already, so nothing but the log is written from here on. */
function withTraders(kind: "group" | "per-event" = "group") {
  const x = open(kind);
  const who = names.map((n) => join(x.m, n).who);
  for (const w of who) x.m.submit(w, buy(90, 1));
  x.fs.fsyncs = x.fs.appends = 0;
  return { ...x, who };
}
const order = (i: number) => (i % 2 ? buy(100, 1 + (i % 3), { ref: `r${i}` }) : sell(100, 1 + (i % 4), { ref: `r${i}` }));

describe("--durability group", () => {
  it("orders that wait together are one write and one fsync, and everybody gets his own answer", async () => {
    const { m, fs, desk, who } = withTraders();
    const first = m.last() + 1;
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => desk.submit(who[i % 3] as ParticipantId, order(i), PROOF)));
    expect(answers).toEqual(Array.from({ length: 30 }, (_, i) => ({ ok: true, value: first + i })));
    expect([fs.appends, fs.fsyncs]).toEqual([1, 1]);
  });

  it("without it every order has its own fsync, as before", async () => {
    const { fs, desk, who } = withTraders("per-event");
    await Promise.all(Array.from({ length: 30 }, (_, i) => desk.submit(who[i % 3] as ParticipantId, order(i), PROOF)));
    expect([fs.appends, fs.fsyncs]).toEqual([30, 30]);
  });

  it("the market and its log are the same with both", async () => {
    const run = async (kind: "group" | "per-event") => {
      const { m, fs, desk } = open(kind);
      const traders = names.map((n) => join(m, n).who);
      await Promise.all(Array.from({ length: 60 }, (_, i) => desk.submit(HOUSE[i % 2 ? "maker" : "taker"], order(i), PROOF)));
      return { log: fs.read(LOG), n: traders.length, book: m.book() };
    };
    expect(await run("group")).toEqual(await run("per-event"));
  });

  it("nobody hears of an order before it is on the disk: not its sender, and nobody who waits for news", async () => {
    const { m, fs, desk, who } = withTraders();
    const heard: string[] = [];
    const seen: string[][] = [];
    fs.atFsync = () => seen.push([...heard]);
    void m.news(m.last(), new AbortController().signal).then(() => heard.push("news"));
    const all = Promise.all([0, 1, 2].map((i) => desk.submit(who[i] as ParticipantId, order(i), PROOF).then(() => heard.push("answer"))));
    await Promise.resolve(); // a turn of the promises, and not of the disk
    expect(m.last()).toBe(4);
    await all;
    await turns();
    expect(seen).toEqual([[]]);
    expect([...heard].sort()).toEqual(["answer", "answer", "answer", "news"]);
  });

  it("if the fsync fails, nobody gets a yes, nobody is told, and the market stops", async () => {
    const { m, fs, desk, who } = withTraders();
    let told = false;
    void m.news(m.last(), new AbortController().signal).then(() => (told = true));
    fs.failNextFsync = true;
    const answers = await Promise.allSettled([0, 1, 2, 3].map((i) => desk.submit(who[i % 3] as ParticipantId, order(i), PROOF)));
    await turns();
    expect(answers.map((a) => a.status)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
    expect([m.hasFailed(), m.isOpen(), told]).toEqual([true, false, false]);
    await expect(desk.submit(who[0] as ParticipantId, order(9), PROOF)).rejects.toThrow("stopped after an error");
  });

  it("if the disk fails in the middle of a group, nobody of it gets a yes, also not the ones before", async () => {
    const { m, fs, desk, who } = withTraders();
    const late = join(m, "Late").who; // his first order writes his name down, too
    const write = fs.fsync.bind(fs);
    fs.fsync = (path) => {
      if (path !== LOG) throw new Error("the disk is broken");
      write(path);
    };
    const answers = await Promise.allSettled([who[0], late, who[1]].map((w, i) => desk.submit(w as ParticipantId, order(i), PROOF)));
    expect(answers.map((a) => a.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(m.hasFailed()).toBe(true);
  });

  it("a power cut after any number of bytes of a group: what was confirmed is there, and the market opens by itself", async () => {
    const { m, fs, desk, who } = withTraders();
    const confirmed = m.last();
    let before: MemoryFileSystem | undefined;
    fs.atFsync = () => (before = fs.copy());
    await Promise.all([0, 1, 2, 3, 4].map((i) => desk.submit(who[i % 3] as ParticipantId, order(i), PROOF)));
    const size = (fs.read(LOG) as string).length - lengthOf(fs, confirmed);
    for (let keep = 0; keep <= size; keep++) {
      const disk = (before as MemoryFileSystem).copy();
      disk.crash((p) => (p === LOG ? keep : 0));
      const { state } = recover(disk, DIR, { chain: true });
      expect(state.lastSeq).toBeGreaterThanOrEqual(confirmed);
      expect((fs.read(LOG) as string).startsWith(disk.read(LOG) as string)).toBe(true);
    }
  });

  it("if a power cut leaves a hole in a group, the start asks the operator, and nothing that was confirmed is lost", async () => {
    const { m, fs, desk, who } = withTraders();
    const confirmed = m.last();
    await Promise.all(Array.from({ length: 20 }, (_, i) => desk.submit(who[i % 3] as ParticipantId, order(i), PROOF)));
    const from = Math.ceil((lengthOf(fs, confirmed) + 1) / 512) * 512; // a whole sector that never got to the disk
    const disk = new MemoryFileSystem();
    const text = fs.read(LOG) as string;
    disk.create(LOG);
    disk.append(LOG, `${text.slice(0, from)}${"\0".repeat(512)}${text.slice(from + 512)}`);
    expect(() => recover(disk, DIR)).toThrow(DamagedLogError);
    expect(recover(disk, DIR, { acceptLoss: true }).state.lastSeq).toBeGreaterThanOrEqual(confirmed);
  });

  it("the same order twice in one group is one order", async () => {
    const { m, desk, who } = withTraders();
    const [a, b] = await Promise.all([1, 1].map(() => desk.submit(who[0] as ParticipantId, buy(95, 2, { ref: "same" }), PROOF)));
    expect(a).toEqual({ ok: true, value: m.last() });
    expect(b).toEqual(a);
  });

  it("a refused order, and one that fails because of a mistake in this program, do not hurt the others", async () => {
    const { m, desk, who } = withTraders();
    const last = m.last();
    const all = await Promise.allSettled([desk.submit(who[0] as ParticipantId, buy(95, 1), PROOF), desk.submit("Asha" as ParticipantId, buy(95, 1), PROOF), desk.submit(who[1] as ParticipantId, { type: "Nonsense" }, PROOF), desk.submit(who[2] as ParticipantId, buy(94, 1), PROOF)]);
    expect(all.map((a) => (a.status === "rejected" ? "thrown" : a.value.ok ? a.value.value : a.value.why))).toEqual([last + 1, "thrown", "bad request", last + 2]);
    expect(m.hasFailed()).toBe(false);
  });

  it("an order that came before its trader took all tokens back is written before that, and never after it", async () => {
    const { m, desk, who } = withTraders();
    const last = m.last();
    const sent = desk.submit(who[0] as ParticipantId, buy(95, 1), PROOF);
    const back = desk.revoke(who[0] as ParticipantId, PROOF);
    expect(m.last()).toBe(last + 1); // it did not wait for its turn
    expect([(await sent).ok, (await back).ok]).toEqual([true, true]);
    await turns();
    expect(m.last()).toBe(last + 1);
  });

  it("more than fit into one group are several, and none is forgotten", async () => {
    const { m, fs, desk } = withTraders();
    const last = m.last();
    const n = 2 * MOST_TOGETHER + 5;
    await Promise.all(Array.from({ length: n }, (_, i) => desk.submit(HOUSE.maker, buy(80, 1, { ref: `m${i}` }), PROOF)));
    expect(m.last()).toBe(last + n);
    expect(fs.appends).toBeGreaterThanOrEqual(3);
    expect(fs.appends).toBeLessThan(20); // a snapshot in between flushes, too
  });
});

/** How long the log is with its first `count` records. */
function lengthOf(fs: MemoryFileSystem, count: number): number {
  return (fs.read(LOG) as string).split("\n").slice(0, count).join("\n").length + 1;
}
