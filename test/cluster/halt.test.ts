// A halt and a mass cancel on three machines (D88): they go through the journal like every order, so they have one place among all orders, on every
// machine the same one, and they count when they are confirmed.

import { describe, expect, it } from "vitest";
import type { AskEntries } from "../../src/cluster/member.js";
import type { Output, ParticipantId } from "../../src/domain/types.js";
import { Replica } from "../../src/server/replica.js";
import type { LogReply } from "../../src/server/protocol.js";
import { stateHash } from "../../src/replay/replay.js";
import { cluster, signIn } from "../support/cluster.js";
import { M, three, type Machine } from "../support/machines.js";
import { buy, sell } from "../support/server.js";

const HALT = { type: "Halt", ref: "h" };
const EVERYBODYS = { type: "OperatorCancel", everybody: true, ref: "e" };
const good = (value: number) => ({ ok: true, value });
const NOT_CONFIRMED = { ok: false, why: "not confirmed", error: "the command was written down but is not confirmed: send it again with the same ref" };

const market = (m: Machine) => m.ledger.market;
const open = (m: Machine): number[] => {
  const { bids, asks } = market(m).book();
  return [...bids, ...asks].flatMap((l) => l.orders.map((o) => o.orderId as number));
};
const hash = (m: Machine): string => stateHash(market(m).stateNow());
/** What the engine has answered to event `seq`, worked out from the log of this machine. */
const answer = (m: Machine, seq: number): Output[] => {
  const all: Output[][] = [];
  const copy = new Replica();
  copy.absorb(market(m).read(copy.position()) as LogReply, (_event, outputs) => all.push([...outputs]));
  return all[seq - 1] as Output[];
};
/** Three machines, all with two orders of Asha (events 2 and 3) and one of Ravi (event 4). */
function busy(): [Machine, Machine, Machine] {
  const all = three();
  all[0].order("Asha", buy(90, 1));
  all[0].order("Asha", sell(110, 2));
  all[0].order("Ravi", buy(91, 3));
  for (const m of [all[1], all[2], all[1], all[2]]) m.follow(all[0]);
  expect(all.map(open)).toEqual([[3, 1, 2], [3, 1, 2], [3, 1, 2]]);
  return all;
}

describe("on three machines", () => {
  it("a halt counts when it is confirmed: orders that were on their way before it get in, later ones do not, on every machine", () => {
    const [one, two, last] = busy();
    const before = one.order("Ravi", buy(92, 1));
    const halt = one.order("Boss", HALT, true);
    const after = one.order("Ravi", buy(93, 1));
    expect([before.answer, halt.answer, after.answer, market(one).haltedAt()]).toEqual([undefined, undefined, undefined, 0]); // only written down by the leader
    two.follow(one);
    expect([before.answer, halt.answer, after.answer]).toEqual([good(5), good(6), good(7)]);
    last.follow(one);
    for (const m of [one, two, last]) {
      expect([market(m).haltedAt(), open(m), answer(m, 5), answer(m, 7)], `machine ${m.nr}`).toEqual([6, [4, 3, 1, 2], [{ type: "Accepted", orderId: 4 }], [{ type: "Rejected", orderId: 5, reason: "market halted" }]]);
      expect(market(m).answerTo(6)).toEqual([{ type: "Halted", since: 6 }]);
    }
    expect(new Set([one, two, last].map(hash)).size).toBe(1);
  });

  it("whoever is disabled is out from its place in the log on: an order that was on its way before it is cancelled with the others, a later one is refused, on every machine and also under the next leader (D92)", () => {
    const [one, two, last] = busy();
    const before = one.order("Asha", buy(89, 1));
    const off = one.order("Boss", { type: "Disable", participant: "Asha", ref: "d" }, true);
    const after = one.order("Asha", buy(88, 1)); // the leader has not applied it yet, so the engine has to refuse this one
    expect([before.answer, off.answer, after.answer]).toEqual([undefined, undefined, undefined]);
    two.follow(one);
    expect([before.answer, off.answer, after.answer]).toEqual([good(5), good(6), good(7)]);
    expect(one.order("Asha", buy(88, 1)).answer).toMatchObject({ ok: false, why: "disabled" }); // from now on it does not get as far as the journal
    last.follow(one);
    for (const m of [one, two, last]) {
      expect([market(m).disabledSince("Asha" as ParticipantId), open(m), answer(m, 7)], `machine ${m.nr}`).toEqual([6, [3], [{ type: "Rejected", orderId: 5, reason: "trader disabled" }]]);
      expect(market(m).answerTo(6)?.[0]).toEqual({ type: "Disabled", since: 6 });
    }
    // The leader is gone. The next one knows it, and answers the same request in the same way.
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    expect(two.order("Asha", buy(88, 1)).answer).toMatchObject({ ok: false, why: "disabled" });
    expect(two.order("Boss", { type: "Disable", participant: "Asha", ref: "d" }, true).answer).toEqual(good(6));
    const on = two.order("Boss", { type: "Enable", participant: "Asha" }, true);
    last.follow(two);
    expect(on.answer?.ok).toBe(true);
    const back = two.order("Asha", buy(88, 1));
    last.follow(two);
    one.restart();
    one.follow(two);
    expect([back.answer?.ok, new Set([one, two, last].map(hash)).size, open(one).length]).toEqual([true, 1, 2]);
  });

  it("a mass cancel is about what is open at its place in the log, and not about what its sender saw: also about a trade and an order that were on their way before it", () => {
    const [one, two, last] = busy();
    const trade = one.order("Uma", sell(91, 1)); // with order 3 of Ravi, who has 3 lots there
    const before = one.order("Ravi", buy(92, 1));
    const stop = one.order("Boss", EVERYBODYS, true);
    const after = one.order("Ravi", buy(93, 1));
    expect(open(one)).toEqual([3, 1, 2]); // that is what everybody sees until then
    two.follow(one);
    last.follow(one);
    expect([trade, before, stop, after].map((o) => o.answer)).toEqual([5, 6, 7, 8].map(good));
    for (const m of [one, two, last]) {
      const cancelled = [[5, 1], [3, 2], [1, 1], [2, 2]].map(([orderId, remainingQty]) => ({ type: "Cancelled", orderId, remainingQty }));
      expect(market(m).answerTo(7), `machine ${m.nr}`).toEqual([...cancelled, { type: "AllCancelled", orders: 4 }]);
      expect([open(m), hash(m)], `machine ${m.nr}`).toEqual([[6], hash(one)]);
    }
  });

  it("what the operator does makes nobody's name his for good, not even his own: only a trader's own command does (D75)", () => {
    const [one, two] = busy();
    one.order("Boss", HALT, true);
    one.order("Boss", { type: "OperatorCancel", participant: "Asha", ref: "a" }, true);
    two.follow(one);
    expect([one, two].map((m) => m.ledger.notes().includes("Boss"))).toEqual([false, false]);
    one.order("Boss", { type: "CancelAll", ref: "c" }, true); // here he is a trader
    two.follow(one);
    expect([one, two].map((m) => m.ledger.notes().includes('"name":"Boss"'))).toEqual([true, true]);
  });

  it("the next leader goes on with a halted market, answers the same request in the same way, and ends the halt when the operator says so", () => {
    const [one, two, last] = busy();
    one.order("Boss", HALT, true);
    one.order("Asha", { type: "CancelAll", ref: "c" });
    two.follow(one);
    expect(two.stand(last)).toBe(true); // the old leader has nothing more to say
    last.follow(two);
    expect(two.order("Boss", HALT, true).answer).toEqual(good(5));
    expect(two.order("Asha", { type: "CancelAll", ref: "c" }).answer).toEqual(good(6));
    expect(market(two).answerTo(6)).toEqual([{ type: "Cancelled", orderId: 1, remainingQty: 1 }, { type: "Cancelled", orderId: 2, remainingQty: 2 }, { type: "AllCancelled", orders: 2 }]);
    const refused = two.order("Ravi", buy(94, 1));
    last.follow(two);
    expect([refused.answer, answer(two, 7)]).toEqual([good(7), [{ type: "Rejected", orderId: 4, reason: "market halted" }]]);
    const resumed = two.order("Boss", { type: "Resume" }, true);
    const taken = two.order("Ravi", buy(94, 1));
    last.follow(two);
    one.member.takeWho(two.who());
    one.follow(two);
    expect([resumed.answer, taken.answer]).toEqual([good(8), good(9)]);
    expect([one, two, last].map((m) => [market(m).haltedAt(), open(m), hash(m)])).toEqual(Array.from({ length: 3 }, () => [0, [5, 3], hash(two)]));
  });

  it("if the leader is lost before anybody has confirmed a mass cancel, the sender hears just that, nothing is cancelled anywhere, and asking again does it once", () => {
    const [one, two, last] = busy();
    const lost = one.order("Boss", EVERYBODYS, true); // only on the disk of machine 1
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    one.member.takeWho(two.who());
    one.desk.settle();
    expect(lost.answer).toEqual(NOT_CONFIRMED);
    expect([two, last].map(open)).toEqual([[3, 1, 2], [3, 1, 2]]);
    const again = two.order("Boss", EVERYBODYS, true);
    last.follow(two);
    one.follow(two);
    expect(again.answer).toEqual(good(5));
    for (const m of [one, two, last]) expect([open(m), m.events().filter((l) => l.includes("OperatorCancel")).length, market(m).answerTo(5)?.at(-1)]).toEqual([[], 1, { type: "AllCancelled", orders: 3 }]);
  });

  it("if the leader is lost after another machine has it, but before anybody has heard of it, the next leader has it, and asking again gives its place", () => {
    const [one, two, last] = busy();
    const lost = one.order("Boss", EVERYBODYS, true);
    two.member.take(one.member.answer(two.member.ask() as AskEntries) as never); // written down by machine 2, which does not come to tell it
    expect([lost.answer, open(two)]).toEqual([undefined, [3, 1, 2]]);
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    expect(two.order("Boss", EVERYBODYS, true).answer).toEqual(good(5));
    expect([two, last].map(open)).toEqual([[], []]);
  });

  it("a power cut of any machine loses neither the halt nor the cancels, and the answer is known again", () => {
    const [one, two, last] = busy();
    one.order("Boss", HALT, true);
    one.order("Boss", EVERYBODYS, true);
    for (const m of [two, last, two, last]) m.follow(one);
    const said = market(one).answerTo(6);
    for (const m of [one, two, last]) {
      m.restart();
      expect([market(m).haltedAt(), open(m)], `machine ${m.nr}`).toEqual([5, []]);
    }
    expect(one.stand(two)).toBe(true);
    two.hear(one);
    two.follow(one);
    expect(one.order("Boss", EVERYBODYS, true).answer).toEqual(good(6));
    expect([market(one).answerTo(6), said?.length]).toEqual([said, 4]);
  });

  it("only the operator may do it here, too, and the name of a trader whose first command is a CancelAll is on all machines", () => {
    const [one, two, last] = busy();
    const { i } = one.member.lastEntry();
    for (const body of [HALT, EVERYBODYS, { type: "Resume" }]) expect(one.order("Asha", body).answer).toMatchObject({ ok: false, why: "not allowed" });
    expect(one.order("Asha", { type: "CancelAll", participant: "Ravi" }).answer).toMatchObject({ ok: false, why: "not allowed" });
    expect(one.member.lastEntry().i).toBe(i); // nothing of it was written down
    one.order("Uma", { type: "CancelAll" });
    for (const m of [two, last]) m.follow(one);
    for (const m of [one, two, last]) expect((m.fs.read(`${M}/names.key`) as string).match(/Uma/g)).toHaveLength(1);
  });
});

describe("with real connections", () => {
  it("the operator halts and empties the market at a machine that does not lead, and hears there what was done; a trader can't", async () => {
    const { three: start, errors } = await cluster();
    const [one, two, last] = await start();
    const { asha, proof } = await signIn(two);
    const operator = { ...proof, operator: true };
    for (const k of [1, 2]) expect(await two.runner.desk.submit(asha, buy(100, k), proof)).toEqual(good(k + 1));
    for (const body of [HALT, EVERYBODYS]) expect(await last.runner.desk.submit(asha, body, proof)).toMatchObject({ ok: false, why: "not allowed" });
    expect(await last.runner.desk.submit(asha, HALT, operator)).toEqual(good(4));
    expect(await last.runner.desk.submit(asha, buy(100, 3), proof)).toEqual(good(5));
    expect(await two.runner.desk.submit(asha, EVERYBODYS, operator)).toEqual(good(6));
    expect(two.market.answerTo(6)).toEqual([{ type: "Cancelled", orderId: 1, remainingQty: 1 }, { type: "Cancelled", orderId: 2, remainingQty: 2 }, { type: "AllCancelled", orders: 2 }]);
    await expect.poll(() => [one, two, last].map((m) => [m.market.last(), m.market.haltedAt(), stateHash(m.market.stateNow())]), { timeout: 5_000 }).toEqual(Array.from({ length: 3 }, () => [6, 4, stateHash(one.market.stateNow())]));
    expect(await last.runner.desk.submit(asha, EVERYBODYS, operator)).toEqual(good(6)); // the same one again, at another machine
    expect(errors).toEqual([]);
  });

  it("two operators at two machines at the same moment: each command has one place, the same everywhere, and every order is cancelled once", async () => {
    const { three: start, errors } = await cluster();
    const [one, two, last] = await start();
    const { asha, proof } = await signIn(two);
    for (let k = 1; k <= 9; k++) expect(await two.runner.desk.submit(asha, buy(90 + k, k), proof)).toEqual(good(k + 1));
    const olga = await last.runner.desk.join("Olga", undefined);
    if (!olga.ok) throw new Error(olga.error);
    const here = (body: object) => two.runner.desk.submit(asha, body, { ...proof, operator: true });
    const there = (body: object) => last.runner.desk.submit(olga.value.participant as ParticipantId, body, { token: olga.value.token, operator: true });
    const sent = await Promise.all([here({ ...HALT, ref: "h1" }), there({ ...HALT, ref: "h2" }), here({ ...EVERYBODYS, ref: "e1" }), there({ ...EVERYBODYS, ref: "e2" }), there({ ...EVERYBODYS, ref: "e1" })]);
    const [h1, h2, e1, e2, again] = sent.map((a) => (a.ok ? a.value : 0)) as [number, number, number, number, number];
    expect([h1, h2, e1, e2].sort((a, b) => a - b)).toEqual([11, 12, 13, 14]);
    expect(again).toBe(e1); // the operators have their refs together, so what both ask for is one command
    await expect.poll(() => [one, two, last].map((m) => m.market.last()), { timeout: 5_000 }).toEqual([14, 14, 14]);
    for (const { market } of [one, two, last]) {
      expect([market.haltedAt(), market.answerTo(h1), market.answerTo(h2)]).toEqual([Math.min(h1, h2), ...Array.from({ length: 2 }, () => [{ type: "Halted", since: Math.min(h1, h2) }])]);
      expect([e1, e2].map((seq) => market.answerTo(seq)?.length).sort()).toEqual([1, 10]); // the first one has cancelled all of them, and the second one says that there were none
      expect(stateHash(market.stateNow())).toBe(stateHash(one.market.stateNow()));
    }
    expect(errors).toEqual([]);
  });
});
