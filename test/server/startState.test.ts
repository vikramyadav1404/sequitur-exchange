// A page can begin with a state in place of the first event (D81). From there on it has to be the same as a page that has replayed everything.

import { describe, expect, it } from "vitest";
import type { OrderId, ParticipantId } from "../../src/domain/types.js";
import { Owners } from "../../src/book/owners.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { canonicalState, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { checkEvery, type Market } from "../../src/server/market.js";
import { crcOf, type LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { decodeState, encodeState, NOT_TOLD, type StateReply } from "../../src/server/startState.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { randomCommands } from "../../src/sim/logText.js";
import { Rand } from "../../src/sim/rand.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { buy, join, ManualClock, openMarket, sell } from "../support/server.js";

const DIR = "live";
/** What goes over the network. */
const sent = (s: StateReply): unknown => JSON.parse(JSON.stringify(s));
const begin = (m: Market): Replica => {
  const r = decodeState(sent(m.startState()));
  if (!r.ok) throw new Error(r.error);
  return new Replica(r.value);
};
const follow = (m: Market, copy: Replica): Replica => {
  for (let r = m.read(copy.position()) as LogReply; r.lines.length > 0; r = m.read(copy.position()) as LogReply) expect(copy.absorb(r)).toEqual({ ok: true, value: undefined });
  return copy;
};

describe("a state to begin with", () => {
  it.each([
    ["is the state after some event, and a copy that begins with it stays the same as one that has every event (random markets, all kinds of commands)", randomCommands],
    ["the same where orders are changed while they are filled (D87)", amendMix],
    ["the same where the market is halted and orders are cancelled all at once (D88)", haltMix],
    ["the same where traders are disabled and come back (D92)", (seed: number, n: number) => haltMix(seed, n, true)],
  ] as const)("%s", (_name, make) => {
    let auctions = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const commands = make(seed, 120);
      const ex = DurableExchange.open(new MemoryFileSystem(), DIR, new FakeClock(), { durability: { kind: "none" } });
      const at = new Rand(seed).int(1, 110);
      let copy: Replica | undefined;
      const all = new Replica();
      commands.forEach((c, i) => {
        const { event } = ex.submit(c);
        const line = { seq: event.seq, command: event.command };
        expect(line.seq).toBe(i + 1);
        const state = ex.current();
        if (i + 1 === at) {
          const r = decodeState(sent(encodeState(state, "0badcafe", stateHash(state))));
          copy = new Replica((r as { value: NonNullable<ConstructorParameters<typeof Replica>[0]> }).value);
          expect(copy.position()).toEqual({ after: at, crc: "0badcafe" });
          expect(copy.begunAfter).toBe(at);
          expect(canonicalState(copy.current())).toBe(canonicalState(state));
          if (state.phase.kind === "ClosingAuction") auctions++;
        }
      });
      const lines = readLines(ex, commands.length);
      for (const c of [all, copy as Replica]) expect(c.absorb({ lines, last: lines.length, online: 0, check: { seq: ex.current().lastSeq, stateHash: stateHash(ex.current()) } })).toEqual({ ok: true, value: undefined });
      expect(canonicalState((copy as Replica).current())).toBe(canonicalState(all.current()));
      expect((copy as Replica).checked()).toBe(commands.length);
    }
    expect(auctions).toBeGreaterThan(make === randomCommands ? 3 : 0);
  });

  it("says whose the orders are that can still trade, and of the others only that their numbers are used", () => {
    const m = openMarket();
    const { who: asha } = join(m, "Asha");
    const { who: ravi } = join(m, "Ravi");
    for (const [who, body] of [[asha, buy(90, 5)], [ravi, sell(90, 2)], [ravi, buy(80, 1)], [asha, { type: "Cancel", orderId: 3 }], [ravi, { type: "Cancel", orderId: 3 }]] as const) m.submit(who, body);
    const { book } = begin(m).current();
    expect([1, 2, 3, 4].map((id) => book.ownerOf(id as OrderId))).toEqual([asha, NOT_TOLD, NOT_TOLD, undefined]);
    expect(m.startState().ids).toEqual([0, 3]);
    expect(JSON.stringify(m.startState())).not.toContain("trader"); // nothing about anybody who has no order and no position
  });

  it("is refused if anything in it was changed that the state hash is of, or if it is something else", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    for (let i = 0; i < 6; i++) m.submit(who, i % 2 ? sell(100 + i, 3) : buy(90 + i, 3));
    const good = sent(m.startState()) as Record<string, unknown>;
    expect(decodeState(good).ok).toBe(true);
    for (const change of [{ after: 5 }, { ids: [1, 6] }, { ids: [0, 7] }, { ids: [0, 6, 1] }, { names: ["Ravi"] }, { Buy: [] }, { Sell: good["Buy"] }, { risk: null }, { phase: ["Closed"] }, { hash: "0" }, { v: 2 }]) {
      const r = decodeState({ ...good, ...change });
      expect([JSON.stringify(change), r.ok]).toEqual([JSON.stringify(change), JSON.stringify(change) === '{"ids":[0,6,1]}']); // a range without a length is no range
    }
    for (const other of [undefined, null, 7, "x", {}, [], { v: 1 }]) expect(decodeState(other).ok).toBe(false);
  });

  it("a wrong state is found by a copy that replays everything", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    m.submit(who, buy(90, 3));
    const { hash, after } = m.startState();
    m.submit(who, buy(91, 3));
    expect(follow(m, new Replica(undefined, { seq: after, stateHash: hash })).position().after).toBe(3);
    const wrong = new Replica(undefined, { seq: after, stateHash: hash.replace(/./, (c) => (c === "0" ? "1" : "0")) });
    expect(wrong.absorb(m.read(wrong.position()) as LogReply)).toEqual({ ok: false, error: "the state that the server has given for event 2 was not the one that the log gives" });
  });

  it("is not computed again for everybody who asks, only when it has become old", () => {
    const clock = new ManualClock();
    const m = openMarket(undefined, clock);
    const { who } = join(m, "Asha");
    const first = m.startState();
    const step = (n: number) => {
      for (let i = 0; i < n; i++) {
        clock.ms += 1_000;
        if (!m.submit(who, i % 2 ? sell(100, 1) : buy(100, 1)).ok) throw new Error("refused");
      }
    };
    step(1_000);
    expect(m.startState()).toBe(first);
    expect(canonicalState(follow(m, begin(m)).current())).toBe(canonicalState(follow(m, new Replica()).current()));
    step(1_100);
    const second = m.startState();
    expect(second).not.toBe(first);
    expect(second.after).toBe(m.last());
    expect(m.startState()).toBe(second);
    expect(checkEvery(10_000_000)).toBeGreaterThan(2_000); // with very many ids it gets older, because it takes longer
  });

  it("stays small, however many orders there have been", () => {
    const clock = new ManualClock();
    const m = openMarket(undefined, clock);
    const { who } = join(m, "Asha");
    const sizes = [500, 2_500].map((n) => {
      while (m.last() < n) {
        clock.ms += 1_000;
        m.submit(who, m.last() % 2 ? sell(100, 1) : buy(100, 1));
      }
      return JSON.stringify(m.startState()).length;
    });
    expect(Math.max(...sizes)).toBeLessThan(1_000);
  });
});

describe("ranges of ids", () => {
  it("are the same as single ids, in any order and size (fixed seed)", () => {
    const rand = new Rand(81);
    for (let i = 0; i < 200; i++) {
      const [one, many] = [new Owners(), new Owners()];
      const parts: [number, number, ParticipantId][] = [];
      let next = rand.int(1, 3_000);
      for (let k = 0; k < rand.int(1, 8); k++) {
        const count = rand.pick([1, 2, 8, 9, 40, 1_024, rand.int(1, 5_000)]);
        parts.push([next, count, `t${rand.int(1, 3)}` as ParticipantId]);
        next += count + rand.pick([0, 1, 500, 5_000]);
      }
      parts.sort(() => rand.int(-1, 1));
      for (const [from, count, who] of parts) {
        many.addRange(from as OrderId, count, who);
        for (let id = from; id < from + count; id++) one.add(id as OrderId, who);
      }
      const all = (o: Owners) => {
        const list: string[] = [];
        o.each((id, who) => list.push(`${id} ${who}`));
        return [list.join(","), o.size, o.largest(), o.clone().largest()];
      };
      expect(all(many)).toEqual(all(one));
      const ranges: number[] = [];
      many.eachRange((from, count) => void ranges.push(...Array.from({ length: count }, (_, n) => from + n)));
      expect(ranges.length).toBe(many.size);
      const [from, count] = parts[0] as [number, number, ParticipantId];
      expect(() => many.addRange((from + count - 1) as OrderId, 20, "x" as ParticipantId)).toThrow("is used twice");
    }
  });
});

function readLines(ex: DurableExchange, count: number): string[] {
  const fs = (ex as unknown as { fs: MemoryFileSystem }).fs;
  const lines = (fs.read(`${DIR}/log.ndjson`) as string).split("\n").slice(0, -1);
  expect([lines.length, crcOf(lines[0] as string).length]).toEqual([count, 8]);
  return lines;
}
