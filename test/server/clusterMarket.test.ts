// A market whose events another machine has put in order (D83, D85): for its traders it is a market like any other.

import { describe, expect, it } from "vitest";
import type { ParticipantId, SequencedEvent } from "../../src/domain/types.js";
import { HOUSE, Market, UNUSED_NAME_MS } from "../../src/server/market.js";
import { KEY_NAME } from "../../src/server/names.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { buy, DIR, join, ManualClock } from "../support/server.js";

const ASHA = "Asha" as ParticipantId;
const open = (fs = new MemoryFileSystem(), clock = new ManualClock()) => Market.open({ fs, dir: DIR, clock, makeKey: () => "key", inCluster: true });
const order = (seq: number, participant: string) => ({ seq, ts: seq, ref: `r${seq}`, command: { type: "NewLimit", orderId: seq, participant, side: "Buy", price: 90, qty: 1 } }) as unknown as SequencedEvent;
const why = (r: { ok: boolean }) => (r as { why?: string }).why;

/** Is whoever waits for news told when this is done? */
function isTold(m: Market, work: () => void): boolean {
  void m.news(m.last(), new AbortController().signal);
  expect(m.waiting()).toBe(1);
  work();
  return m.waiting() === 0;
}

describe("a market of a cluster", () => {
  it("writes nothing on its own, and whoever waits is told of the events that come, one or many", () => {
    const m = open();
    expect(m.last()).toBe(0);
    expect(isTold(m, () => m.apply(order(1, "Asha")))).toBe(true);
    expect(isTold(m, () => m.applyAll([order(2, "Ravi"), order(3, "Asha")]))).toBe(true);
    expect(m.last()).toBe(3);
    // It could lead at any moment, so it knows the next number and every ref.
    expect(m.prepare(ASHA, buy(80, 1))).toMatchObject({ ok: true, value: { command: { orderId: 4, participant: "Asha" } } });
    expect([1, 3].map((n) => m.prepare(ASHA, buy(90, 1, { ref: `r${n}` })))).toEqual([1, 3].map((known) => ({ ok: true, value: { known } })));
    expect(why(m.prepare("Ravi" as ParticipantId, buy(91, 1, { ref: "r2" })))).toBe("used");
  });

  it("takes a claim that is committed: the name is not free any more, here and after a restart, and whoever waits is told", () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const m = open(fs, clock);
    const leader = open(undefined, clock); // it has the same key
    const { token } = join(leader, "Asha");
    const before = join(m, "Asha").token;
    expect(isTold(m, () => m.acceptName(leader.lineToKeep(ASHA) as string))).toBe(true);
    clock.ms += 2 * UNUSED_NAME_MS; // she has never sent a command, but the claim is on every machine
    for (const market of [m, open(fs, clock)]) {
      expect([why(market.join("asha", undefined)), market.isBack("Asha", token), market.isBack("Asha", before)]).toEqual(["taken", true, false]);
      expect(market.lineToKeep(ASHA)).toBeUndefined();
      expect(market.who(market.tokenFor(ASHA).token)).toBe("Asha");
    }
  });

  it("takes the names of another machine as they are, with its key", () => {
    const fs = new MemoryFileSystem();
    const m = open(fs);
    m.applyAll([order(1, HOUSE.maker), order(2, HOUSE.taker)]);
    const mine = join(m, "Asha").token;
    const take = (text: string): void => {
      fs.create(`${DIR}/${KEY_NAME}`);
      fs.append(`${DIR}/${KEY_NAME}`, text);
      m.readNames();
      expect(fs.read(`${DIR}/${KEY_NAME}`)).toBe(text); // nothing to add, also not for the traders of the house
    };
    take('another key\n{"name":"Ravi","claim":7}');
    expect([m.who(mine), why(m.join("ravi", undefined))]).toEqual([undefined, "taken"]);
    // A name from a version without claims: its owner must not get a new claim, or her old tokens would be worthless.
    m.apply(order(3, "Asha"));
    take('another key\n{"name":"Ravi","claim":7}\n{"oldTokensUntil":9000000000000}');
    expect([m.lineToKeep(ASHA), m.lineToKeep("Meena" as ParticipantId)]).toEqual([undefined, expect.stringContaining('"Meena"')]);
  });
});
