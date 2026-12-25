// The shared market without HTTP (D58): names, whose order it is, limits, the log for the clients, and restarts.

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BURST, CHECK_EVERY, HOUSE, Market, MAX_LINES, PER_SECOND } from "../../src/server/market.js";
import { KEY_NAME, loadKey, Names, same } from "../../src/server/names.js";
import { crcOf, START, type LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { nodeFs } from "../../src/storage/nodeFs.js";
import { stateHash } from "../../src/replay/replay.js";
import type { Output, ParticipantId } from "../../src/domain/types.js";
import { buy, DIR, join, ManualClock, openMarket, sell } from "../support/server.js";

/** What a client that starts now sees: all outputs, by event. */
function replay(market: Market): { outputs: (readonly Output[])[]; copy: Replica } {
  const copy = new Replica();
  const outputs: (readonly Output[])[] = [];
  while (copy.position().after < market.last()) {
    const r = copy.absorb(market.read(copy.position()) as LogReply, (_, o) => outputs.push(o));
    if (!r.ok) throw new Error(r.error);
  }
  return { outputs, copy };
}
const types = (outputs: readonly Output[] | undefined) => outputs?.map((o) => (o.type === "Rejected" ? o.reason : o.type));
const why = (a: { ok: boolean }) => ("why" in a ? a.why : "ok");
const text = (lines: readonly string[]) => lines.map((l) => (JSON.parse(l) as { command: object }).command);

describe("names", () => {
  it("a name belongs to whoever took it first, in any spelling, and its token brings it back", () => {
    const m = openMarket();
    const asha = join(m, "Asha");
    expect(m.join("Asha", undefined)).toEqual({ ok: false, why: "taken", error: "somebody else has the name Asha on this server" });
    expect(why(m.join("aSHA", undefined))).toBe("taken");
    expect(why(m.join("Asha", "nonsense"))).toBe("taken");
    expect(why(m.join("Asha", join(m, "Ravi").token))).toBe("taken");
    expect(m.join("Asha", asha.token)).toEqual({ ok: true, value: { participant: asha.who, name: "Asha", token: asha.token } });
    expect(m.who(asha.token)).toBe(asha.who);
  });

  it("the names of the house and of old logs can't be taken; a name must be valid", () => {
    const m = openMarket();
    for (const name of ["House maker", "house TAKER", "legacy"]) expect(why(m.join(name, undefined))).toBe("taken");
    for (const name of ["", " Asha", "a/b", 7, null, undefined]) expect(why(m.join(name, undefined))).toBe("bad request");
  });

  it("a token is only good if this server made it, and nothing about it was changed", () => {
    const names = new Names("key");
    const token = names.token("Asha B" as ParticipantId);
    const who = names.inLog("Asha B");
    expect(names.owner(token)).toBe(who);
    expect(new Names("key").owner(token)).toBe(who);
    expect(new Names("other key").owner(token)).toBeUndefined();
    const [name, rest, proof] = /^([^.]+)\.(.+)\.([^.]+)$/.exec(token)?.slice(1) as [string, string, string];
    const other = Buffer.from("Ravi").toString("base64url");
    for (const bad of ["", ".", name, `${name}.`, `.${proof}`, `${name}.${proof}`, `${other}.${rest}.${proof}`, `${name}.${rest}.${proof}x`, `${name}.${rest}.${proof.slice(1)}`, `${name}.${rest}.${proof}.`]) {
      expect(names.owner(bad)).toBeUndefined();
    }
    expect([same("ab", "ab"), same("ab", "ac"), same("ab", "abc"), same("", "")]).toEqual([true, false, false, true]);
  });

  it("there is room for a limited number of names", () => {
    const m = openMarket();
    let n = 0;
    while (m.join(`T${n}`, undefined).ok) n++;
    expect(n).toBe(997); // 1000 without the two of the house and "legacy"
    expect(m.join("one more", undefined)).toEqual({ ok: false, why: "full", error: "this server has no room for more names" });
  });

  it("a power cut while the key is written leaves the whole key or none", () => {
    class Stopping extends MemoryFileSystem {
      left = Infinity;
      private use(): void {
        if (this.left-- <= 0) throw new Error("power cut");
      }
      override create(path: string): void { this.use(); super.create(path); }
      override append(path: string, data: string): void { this.use(); super.append(path, data); }
      override fsync(path: string): void { this.use(); super.fsync(path); }
      override rename(from: string, to: string): void { this.use(); super.rename(from, to); }
      override fsyncDir(dir: string): void { this.use(); super.fsyncDir(dir); }
    }
    const found: (string | undefined)[] = [];
    for (let steps = 0; steps <= 5; steps++) {
      const fs = new Stopping();
      fs.left = steps;
      if (steps < 5) expect(() => loadKey(fs, DIR, () => "first key")).toThrow("power cut");
      else expect(loadKey(fs, DIR, () => "first key")).toBe("first key");
      fs.left = Infinity;
      fs.fsyncDir(DIR); // a real disk may keep a new name at any time, before the content too
      fs.crash((_, unsynced) => Math.min(3, unsynced));
      found.push(fs.read(`${DIR}/${KEY_NAME}`));
      const key = loadKey(fs, DIR, () => "second key");
      expect(["first key", "second key"]).toContain(key);
      expect(loadKey(fs, DIR, () => "third key")).toBe(key);
    }
    expect(found).toEqual([undefined, undefined, undefined, undefined, "first key", "first key"]);
  });
});

describe("commands", () => {
  it("a new market starts with risk limits, and they apply to every trader", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    expect(text((m.read(START) as LogReply).lines)).toEqual([
      {
        type: "ConfigSet",
        config: {
          collarTicks: 20,
          maxOrderQty: 100,
          maxAbsPosition: 1000,
          overrides: [
            { participant: "House maker", maxAbsPosition: 1_000_000_000 },
            { participant: "House taker", maxAbsPosition: 1_000_000_000 },
          ],
        },
      },
    ]);
    expect(m.submit(who, buy(100, 101))).toEqual({ ok: true, value: 2 });
    expect(types(replay(m).outputs[1])).toEqual(["risk: order qty above limit"]);
  });

  it("the server gives a new order its id and participant, and the sender can't choose them", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    m.submit(who, buy(100, 5));
    m.submit(who, { type: "NewMarket", side: "Sell", qty: 2 });
    m.submit(who, { type: "NewIOC", side: "Buy", price: 9, qty: 1 });
    m.submit(who, { type: "NewFOK", side: "Buy", price: 9, qty: 1, stp: "CancelBoth" });
    expect(text((m.read(START) as LogReply).lines).slice(1)).toEqual([
      { type: "NewLimit", orderId: 1, participant: who, side: "Buy", price: 100, qty: 5 },
      { type: "NewMarket", orderId: 2, participant: who, side: "Sell", qty: 2 },
      { type: "NewIOC", orderId: 3, participant: who, side: "Buy", price: 9, qty: 1 },
      { type: "NewFOK", orderId: 4, participant: who, side: "Buy", price: 9, qty: 1, stp: "CancelBoth" },
    ]);
    for (const own of [{ orderId: 9 }, { participant: "Ravi" }]) {
      expect(m.submit(who, buy(100, 5, own))).toEqual({ ok: false, why: "bad request", error: "the server gives a new order its orderId and participant" });
    }
    expect(m.last()).toBe(5);
  });

  it("only the owner can cancel or amend an order", () => {
    const m = openMarket();
    const asha = join(m, "Asha").who;
    const ravi = join(m, "Ravi").who;
    m.submit(asha, buy(100, 5));
    expect(m.submit(ravi, { type: "Cancel", orderId: 1 })).toEqual({ ok: false, why: "not allowed", error: "order 1 belongs to somebody else" });
    expect(why(m.submit(ravi, { type: "Amend", orderId: 1, newTotalQty: 1 }))).toBe("not allowed");
    expect(m.submit(ravi, { type: "Cancel", orderId: 2 })).toEqual({ ok: false, why: "unknown order", error: "there is no order 2" });
    expect(why(m.submit(asha, { type: "Cancel", orderId: "1" }))).toBe("unknown order");
    expect(m.last()).toBe(2); // nothing of this is in the log
    expect(m.submit(asha, { type: "Amend", orderId: 1, newTotalQty: 4 }).ok).toBe(true);
    expect(m.submit(asha, { type: "Cancel", orderId: 1 }).ok).toBe(true);
    expect(m.submit(asha, { type: "Cancel", orderId: 1 }).ok).toBe(true); // hers, but gone: that is the engine's answer
    expect(replay(m).outputs.slice(2).map(types)).toEqual([["Amended"], ["Cancelled"], ["unknown orderId"]]);
  });

  it("in an auction, too: a waiting market order belongs to its sender", () => {
    const m = openMarket();
    const asha = join(m, "Asha").who;
    const ravi = join(m, "Ravi").who;
    m.submit(asha, { type: "PhaseChange", to: "AuctionInput", referencePrice: 100, bandPercent: 10 }, true);
    m.submit(asha, { type: "NewMarket", side: "Buy", qty: 5 });
    expect(why(m.submit(ravi, { type: "Cancel", orderId: 1 }))).toBe("not allowed");
    expect(m.submit(asha, { type: "Cancel", orderId: 1 }).ok).toBe(true);
    expect(types(replay(m).outputs.at(-1))).toEqual(["Cancelled"]);
    expect(m.phase()).toBe("AuctionInput");
  });

  it("only the operator can change the phase or the limits", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    for (const c of [{ type: "PhaseChange", to: "Closed" }, { type: "ConfigSet", config: {} }]) {
      expect(m.submit(who, c)).toEqual({ ok: false, why: "not allowed", error: "only the operator of this server can do this" });
      expect(m.submit(who, c, true).ok).toBe(true);
    }
    expect(replay(m).copy.current().phase).toEqual({ kind: "Closed" });
  });

  it("what is not a valid command is refused and is not in the log", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    for (const c of [undefined, null, 5, "x", []]) expect(m.submit(who, c)).toEqual({ ok: false, why: "bad request", error: "a command is a JSON object" });
    for (const c of [{}, { type: "toString" }, { type: "NewLimit" }, buy(0, 5), buy(100, 1.5), buy(100, 5, { ttl: 1 }), { type: "Cancel" }]) expect(why(m.submit(who, c))).toBe("bad request");
    expect(m.last()).toBe(1);
    m.submit(who, buy(100, 5));
    expect(text((m.read(START) as LogReply).lines)[1]).toMatchObject({ orderId: 1 }); // refused orders use up no ids
  });

  it("a trader can send some commands at once and then so many a second; the house is not limited", () => {
    const clock = new ManualClock();
    const m = openMarket(undefined, clock);
    const asha = join(m, "Asha").who;
    const ravi = join(m, "Ravi").who;
    const burst = (who: ParticipantId) => {
      let n = 0;
      while (n < 200 && m.submit(who, buy(100, 1)).ok) n++;
      return n;
    };
    expect(burst(asha)).toBe(BURST);
    expect(m.submit(asha, buy(100, 1))).toEqual({ ok: false, why: "too fast", error: `at most ${PER_SECOND} commands a second` });
    expect(burst(ravi)).toBe(BURST); // each trader has a limit of his own
    clock.ms += 1_000;
    expect(burst(asha)).toBe(PER_SECOND);
    clock.ms += 3_600_000;
    expect(burst(asha)).toBe(BURST);
    clock.ms -= 3_600_000; // somebody sets the clock back; she does not have to wait for an hour
    expect(burst(asha)).toBe(0);
    clock.ms += 1_000;
    expect(burst(asha)).toBe(PER_SECOND);
    expect([burst(HOUSE.maker), burst(HOUSE.taker)]).toEqual([200, 200]);
  });
});

describe("the log for the clients", () => {
  it("goes on after the event that the client names, if it is really an event of this log", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    for (let i = 0; i < 4; i++) m.submit(who, buy(100 + i, 1));
    const all = (m.read(START) as LogReply).lines;
    expect(all).toHaveLength(5);
    const crc = crcOf(all[2] as string);
    expect(crc).toMatch(/^[0-9a-f]{8}$/);
    expect(m.read({ after: 3, crc })).toMatchObject({ lines: all.slice(3), last: 5 });
    expect(m.read({ after: 5, crc: crcOf(all[4] as string) })).toMatchObject({ lines: [], last: 5 });
    for (const other of [{ after: 3, crc: "" }, { after: 4, crc }, { after: 6, crc }]) expect(m.read(other)).toBeUndefined();
  });

  it("comes in parts if it is long, and every client can compare its state with the server's", () => {
    const m = openMarket();
    for (let i = 0; i < MAX_LINES + 60; i++) m.submit(HOUSE.maker, i % 2 === 0 ? buy(100, 1) : { type: "Cancel", orderId: (i + 1) / 2 });
    const first = m.read(START) as LogReply;
    expect([first.lines.length, first.last, first.check?.seq]).toEqual([MAX_LINES, MAX_LINES + 61, MAX_LINES]);
    const { copy } = replay(m);
    expect(copy.position().after).toBe(MAX_LINES + 61);
    expect(copy.checked()).toBe(MAX_LINES + 50);
  });

  it("a client that has just come gets a hash of the last event, the others one after every so many events", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    m.submit(who, buy(100, 1));
    const { copy } = replay(m);
    expect(copy.checked()).toBe(2);
    expect((m.read(START) as LogReply).check).toEqual({ seq: 2, stateHash: stateHash(copy.current()) });
    const seen: number[] = [];
    for (let i = 3; i <= CHECK_EVERY + 2; i++) {
      m.submit(HOUSE.maker, buy(50, 1));
      const r = m.read(copy.position()) as LogReply;
      if (r.check !== undefined) seen.push(r.check.seq);
      expect(copy.absorb(r).ok).toBe(true);
    }
    expect(seen).toEqual([CHECK_EVERY]);
    expect(copy.checked()).toBe(CHECK_EVERY);
  });

  it("news comes with the next event, at once if there is one already, and never after the client has gone", async () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    const never = new AbortController().signal;
    await m.news(0, never); // event 1 is there
    let woken = 0;
    const waits = [m.news(1, never).then(() => woken++), m.news(1, never).then(() => woken++)];
    await Promise.resolve();
    expect([woken, m.waiting()]).toEqual([0, 2]);
    m.submit(who, buy(100, 1));
    await Promise.all(waits);
    expect([woken, m.waiting()]).toEqual([2, 0]);
    const gone = new AbortController();
    const w = m.news(2, gone.signal);
    expect(m.waiting()).toBe(1);
    gone.abort();
    await w;
    await m.news(2, gone.signal); // gone before it started to wait
    expect(m.waiting()).toBe(0);
  });

  it("counts the traders who were seen in the last 40 seconds", () => {
    const clock = new ManualClock();
    const m = openMarket(undefined, clock);
    const asha = join(m, "Asha").who;
    const ravi = join(m, "Ravi").who;
    expect(m.online()).toBe(0);
    m.see(asha);
    clock.ms += 30_000;
    m.see(ravi);
    m.see(ravi);
    expect((m.read(START) as LogReply).online).toBe(2);
    clock.ms += 10_000;
    expect(m.online()).toBe(2);
    clock.ms += 1;
    expect(m.online()).toBe(1);
  });

  it("the ones who wait are told when somebody comes, but not that somebody is still there", async () => {
    const clock = new ManualClock();
    const m = openMarket(undefined, clock);
    const asha = join(m, "Asha").who;
    const ravi = join(m, "Ravi").who;
    m.see(asha);
    let told = 0;
    const wait = () => void m.news(1, new AbortController().signal).then(() => told++);
    wait();
    m.see(asha);
    expect(m.waiting()).toBe(1);
    m.see(ravi);
    expect(m.waiting()).toBe(0);
    await Promise.resolve();
    expect([told, m.online()]).toEqual([1, 2]);
    clock.ms += 60_000;
    expect(m.online()).toBe(0);
    wait();
    m.see(ravi); // he was away, so this is news again
    expect(m.waiting()).toBe(0);
  });
});

describe("restarts", () => {
  it("the market goes on after a power cut: orders, ids, names and tokens are all there", () => {
    const fs = new MemoryFileSystem();
    const before = openMarket(fs, undefined, "first key");
    const { who, token } = join(before, "Asha");
    before.submit(who, buy(100, 5));
    before.submit(who, buy(100, 101)); // rejected by the risk gate, but it has used up an id
    const { copy } = replay(before);
    fs.crash(() => 0);
    const after = openMarket(fs, undefined, "never used");
    expect(after.last()).toBe(3);
    expect(after.recovered().events).toHaveLength(3);
    expect(after.who(token)).toBe(who);
    expect(why(after.join("asha", undefined))).toBe("taken");
    expect(after.submit(who, sell(100, 1)).ok).toBe(true);
    expect(text((after.read(copy.position()) as LogReply).lines)).toEqual([
      { type: "NewLimit", orderId: 3, participant: who, side: "Sell", price: 100, qty: 1 },
    ]);
  });

  it("works the same on a real disk", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "seq-"));
    const open = () => Market.open({ fs: nodeFs, dir, clock: new ManualClock(), makeKey: () => "key" });
    const before = open();
    const { who, token } = join(before, "Asha");
    before.submit(who, buy(100, 5));
    before.close();
    const after = open();
    expect([after.last(), after.who(token), after.book()]).toEqual([2, who, before.book()]);
    expect(readdirSync(dir).sort()).toEqual(["log.chain", "log.ndjson", KEY_NAME, "snap-000000000002.json"]);
    rmSync(dir, { recursive: true });
  });

  it("closing lets everybody go, writes a snapshot, and nothing is accepted any more", async () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    const { who } = join(m, "Asha");
    m.submit(who, buy(100, 5));
    const waits = m.news(2, new AbortController().signal);
    m.close();
    m.close();
    await waits;
    await m.news(2, new AbortController().signal);
    expect(m.submit(who, buy(100, 5))).toEqual({ ok: false, why: "stopped", error: "the server is closing" });
    expect(fs.list(DIR)).toEqual(["log.chain", "log.ndjson", KEY_NAME, "snap-000000000002.json"]);
    expect(openMarket(fs).recovered()).toMatchObject({ from: "snap-000000000002.json", replayed: 0 });
  });

  it("closing writes a snapshot only if there is something new since the last one", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    m.close();
    let written = 0;
    const rename = fs.rename.bind(fs);
    fs.rename = (from, to) => (written++, rename(from, to));
    openMarket(fs).close();
    expect(written).toBe(0);
    const again = openMarket(fs);
    again.submit(join(again, "Asha").who, buy(100, 5));
    again.close();
    expect([written, fs.list(DIR).at(-1)]).toEqual([1, "snap-000000000002.json"]);
  });

  it("after a disk error nothing is accepted until the market is opened again", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    const { who } = join(m, "Asha");
    fs.failNextFsync = true;
    expect(() => m.submit(who, buy(100, 5))).toThrow();
    expect(() => m.submit(who, buy(100, 5))).toThrow("open it again");
    expect(m.last()).toBe(1); // no client has seen the event
    expect(openMarket(fs).submit(who, buy(100, 5)).ok).toBe(true);
  });
});
