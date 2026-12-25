// The desk of the leader (D84): from a request to its confirmation, and what happens to commands that are on their way when somebody else leads.

import { describe, expect, it } from "vitest";
import { MOST_WAITING } from "../../src/cluster/leaderDesk.js";
import type { AskEntries, Entries, LogPiece } from "../../src/cluster/member.js";
import { M, three, type Machine } from "../support/machines.js";
import { buy } from "../support/server.js";

const UNKNOWN = { ok: false, why: "not confirmed", error: "the command was written down but is not confirmed: send it again with the same ref" };
const good = (value: number) => ({ ok: true, value });

/** Three machines, all with the same `n` orders of Asha, who is known everywhere then. */
const busy = (n: number): [Machine, Machine, Machine] => {
  const all = three();
  for (let k = 0; k < n; k++) all[0].order("Asha", buy(90, 1));
  for (const m of [all[1], all[2], all[1], all[2]]) m.follow(all[0]);
  return all;
};
/** Machine `m` says that it has everything up to entry `i`. */
const has = (m: Machine, leader: Machine, i: number): void => {
  leader.member.answer({ ...(m.member.ask() as AskEntries), at: { i, t: leader.member.term() } });
  leader.desk.settle();
};
/** Follow without telling the desk of `m` about it, as if all of it happened at once. */
const followsUnseen = (m: Machine, leader: Machine): void => {
  m.member.takeWho(leader.who());
  for (let k = 0; k < 6; k++) m.member.take(leader.member.answer(m.member.ask() as AskEntries) as Entries | LogPiece);
};
const commands = (m: Machine): { type: string; orderId?: number; participant?: string }[] => m.events().map((l) => (JSON.parse(l) as { command: { type: string } }).command);

describe("the desk of the leader", () => {
  it("takes nothing if it does not lead, or has only just begun, and says which", () => {
    const [, two, last] = busy(1);
    const no = (error: string) => ({ ok: false, why: "no leader", error });
    const all = (error: string): void => {
      expect(two.order("Asha", buy(100, 1)).answer).toEqual(no(error));
      expect(two.desk.join("Ravi", undefined)).toEqual(no(error));
      let revoked: unknown;
      two.desk.revoke("Asha" as never, (a) => (revoked = a));
      expect(revoked).toEqual(no(error));
    };
    all("this machine is not the leader");
    expect(two.stand(last)).toBe(true);
    const at = two.member.lastEntry();
    all("the leader has just begun and can't confirm anything yet");
    expect(two.member.lastEntry()).toEqual(at);
    last.follow(two);
    expect([two.order("Asha", buy(100, 1)).answer, two.desk.join("Ravi", undefined).ok]).toEqual([undefined, true]);
  });

  it("answers a command that comes twice when the first one is confirmed, and not earlier", () => {
    const [one, two] = busy(1);
    const { i } = one.member.lastEntry();
    const [a, b] = [buy(100, 1, { ref: "a" }), buy(100, 1, { ref: "b" })];
    const heard = [one.order("Asha", a), one.order("Asha", b), one.order("Asha", b), one.order("Asha", a)];
    const answers = (): unknown[] => heard.map((h) => h.answer);
    expect(answers()).toEqual([undefined, undefined, undefined, undefined]);
    has(two, one, i + 1);
    expect(answers()).toEqual([good(3), undefined, undefined, good(3)]);
    has(two, one, i + 2);
    expect(answers()).toEqual([good(3), good(4), good(4), good(3)]);
    // What is in the market is found there, so nothing of it is kept here.
    const kept = Object.values(one.desk).filter((x) => x instanceof Map || Array.isArray(x)) as (Map<unknown, unknown> | unknown[])[];
    expect(kept.map((x) => ("size" in x ? x.size : x.length))).toEqual([0, 0, 0]);
    expect(one.order("Asha", a).answer).toEqual(good(3));
  });

  it("gives orders their numbers without a gap, and takes a command without a ref for what it is", () => {
    const [one, two] = busy(0);
    one.order("Asha", buy(100, 1));
    two.follow(one);
    one.order("Asha", { type: "Cancel", orderId: 1 });
    const heard = one.order("Asha", buy(100, 2, { ref: "undefined" })); // a ref like any other
    one.order("Asha", buy(101, 3, { ref: "a" }));
    two.follow(one);
    expect(commands(one).slice(1).map((c) => [c.type, c.orderId])).toEqual([["NewLimit", 1], ["Cancel", 1], ["NewLimit", 2], ["NewLimit", 3]]);
    expect(heard.answer).toEqual(good(4));
    expect(one.events()[1]).not.toContain('"ref"');
    // One without a ref is confirmed, and the next one has a ref that reads like none.
    one.order("Asha", buy(102, 1));
    const { i } = one.member.lastEntry();
    const odd = one.order("Ravi", buy(103, 1, { ref: "undefined" }));
    has(two, one, i);
    const last = one.member.lastEntry().i;
    const again = one.order("Ravi", buy(103, 1, { ref: "undefined" }));
    expect([odd.answer, again.answer, one.member.lastEntry().i]).toEqual([undefined, undefined, last]);
  });

  it("does not take more commands than can wait", () => {
    const [one, two] = busy(1);
    for (let k = 0; k < MOST_WAITING - 1; k++) one.order("Asha", buy(100, 1));
    expect(one.order("Asha", buy(100, 1)).answer).toBeUndefined();
    const { i } = one.member.lastEntry();
    expect(one.order("Asha", buy(100, 1)).answer).toEqual({ ok: false, why: "full", error: "too many commands wait for their confirmation" });
    expect(one.member.lastEntry().i).toBe(i);
    two.follow(one);
    expect(one.order("Asha", buy(100, 1)).answer).toBeUndefined();
  });

  it("opens a new market once, and no other one", () => {
    const [one, two, last] = busy(1);
    one.desk.openMarket();
    two.desk.openMarket();
    expect(two.stand(last)).toBe(true);
    two.desk.openMarket(); // it has not confirmed anything yet
    last.follow(two);
    two.desk.openMarket();
    last.follow(two);
    expect(commands(two).filter((c) => c.type === "ConfigSet")).toHaveLength(1);
    const fresh = three();
    expect(commands(fresh[0])).toMatchObject([{ type: "ConfigSet" }]);
  });

  it("takes back only the tokens of a name that somebody has", () => {
    const [one] = busy(1);
    const { i } = one.member.lastEntry();
    let revoked: unknown;
    one.desk.revoke("Nobody at all" as never, (a) => (revoked = a));
    expect([revoked, one.member.lastEntry().i]).toEqual([{ ok: false, why: "bad request", error: "nobody has this name" }, i]);
  });
});

describe("commands that are on their way when somebody else begins to lead", () => {
  it("are forgotten: their senders hear once that nobody knows, and a later answer is never about an old one", () => {
    const [one, two, last] = busy(2);
    const joined = one.desk.join("Ravi", undefined);
    const { token, participant: ravi } = joined.ok ? joined.value : { token: "", participant: "" };
    const heard: unknown[] = [];
    const body = buy(95, 7, { ref: "r" });
    one.desk.submit(ravi as never, body, false, (a) => heard.push(a)); // his claim to the name, and event 4
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    for (const price of [81, 82, 83]) two.order("Asha", buy(price, 1)); // other events with the numbers 4 to 6
    last.follow(two);
    one.member.takeWho(two.who());
    for (let k = 0; k < 3; k++) one.desk.settle();
    expect(heard).toEqual([UNKNOWN]);
    one.follow(two);
    expect(one.events()).toEqual(two.events());

    // Machine 1 leads again, and Ravi asks again with the same ref.
    expect(one.stand(last)).toBe(true);
    last.follow(one);
    const again = one.order(ravi, body);
    expect(again.answer).toBeUndefined(); // event 4 is somebody else's, so his order is not in the market
    last.follow(one);
    two.member.takeWho(one.who());
    two.follow(one);
    expect([again.answer, commands(two)[6], heard.length]).toMatchObject([good(7), { participant: ravi, type: "NewLimit" }, 1]);
    // His claim was dropped with his first order. Now it is on all machines.
    for (const m of [one, two, last]) expect([m.ledger.market.who(token), (m.fs.read(`${M}/names.key`) as string).match(/Ravi/g)?.length], `machine ${m.nr}`).toEqual([ravi, 1]);
    expect(two.order("Asha", buy(80, 1)).answer).toMatchObject({ error: "this machine is not the leader" });
  });

  it("are not taken for the ones of a later term, also if the same machine leads again before anybody has looked", () => {
    const [one, two, last] = busy(2);
    const heard = one.order("Asha", buy(95, 7, { ref: "a" })); // event 4
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    two.order("Asha", buy(81, 1)); // another event 4
    last.follow(two);
    followsUnseen(one, two);
    expect(one.stand(last)).toBe(true);
    for (let k = 0; k < 4; k++) last.member.take(one.member.answer(last.member.ask() as AskEntries) as Entries);
    expect([one.member.isReady(), heard.answer]).toEqual([true, undefined]);
    one.desk.settle();
    expect(heard.answer).toEqual(UNKNOWN);
    // The same if the next command is what it hears first.
    two.member.takeWho(one.who());
    two.follow(one);
    const second = one.order("Asha", buy(95, 7, { ref: "b" }));
    expect(two.stand(last)).toBe(true);
    one.member.takeWho(two.who());
    expect(one.order("Asha", buy(95, 7, { ref: "c" })).answer).toMatchObject({ why: "no leader" });
    expect(second.answer).toEqual(UNKNOWN);
  });
});
