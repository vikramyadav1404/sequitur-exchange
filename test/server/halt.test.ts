// The operator halts the market and cancels orders, and a trader cancels all of his own (D88): who may do it, what the answer says, and what is
// left after a repeated request, a restart or a crash. What the engine does then is in test/stories/halt.stories.test.ts.

import { describe, expect, it } from "vitest";
import { Answers, MOST_TOLD } from "../../src/server/answers.js";
import { House } from "../../src/server/house.js";
import { BURST, countsFor, HOUSE, STOPS, type Market } from "../../src/server/market.js";
import type { LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME } from "../../src/storage/recovery.js";
import { stateHash } from "../../src/replay/replay.js";
import type { Output, ParticipantId, SeqNo, SequencedEvent } from "../../src/domain/types.js";
import { buy, DIR, join, ManualClock, openMarket, sell } from "../support/server.js";

const HALT = { type: "Halt" };
const RESUME = { type: "Resume" };
const MINE = { type: "CancelAll" };
const EVERYBODYS = { type: "OperatorCancel", everybody: true };
const of = (participant: string) => ({ type: "OperatorCancel", participant });
const CLOSED = { type: "PhaseChange", to: "Closed" };

const openOrders = (m: Market): string[] => {
  const { bids, asks } = m.book();
  return [...bids, ...asks].flatMap((l) => l.orders.map((o) => `${o.participant} #${o.orderId}: ${o.qty}`));
};
const cancelled = (...orders: [orderId: number, remainingQty: number][]): object[] => [...orders.map(([orderId, remainingQty]) => ({ type: "Cancelled", orderId, remainingQty })), { type: "AllCancelled", orders: orders.length }];
const seqOf = (r: ReturnType<Market["submit"]>): number => {
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
/** A market with two traders and an operator, who has a name, too. Asha has the orders 1 and 3, Ravi has order 2, and one lot of order 1 is filled. */
function start(fs = new MemoryFileSystem(), clock = new ManualClock()) {
  const m = openMarket(fs, clock);
  const [asha, ravi, boss] = [join(m, "Asha").who, join(m, "Ravi").who, join(m, "Boss").who];
  m.submit(asha, buy(99, 5));
  m.submit(ravi, sell(102, 4));
  m.submit(asha, buy(98, 2));
  m.submit(ravi, sell(99, 1, { type: "NewIOC" }));
  expect(openOrders(m)).toEqual(["Asha #1: 4", "Asha #3: 2", "Ravi #2: 4"]);
  return { m, fs, clock, asha, ravi, boss, operator: (body: object) => m.submit(boss, body, true) };
}
/** The engine's answers to all events, worked out by somebody who only has the log. */
function answersIn(m: Market): Output[][] {
  const all: Output[][] = [];
  const copy = new Replica();
  while (copy.position().after < m.last()) if (!copy.absorb(m.read(copy.position()) as LogReply, (_event, outputs) => all.push([...outputs])).ok) throw new Error("bad log");
  return all;
}

describe("who may do it", () => {
  it("only the operator can halt, resume, or cancel the orders of somebody else, and nothing of a refused request is in the log", () => {
    const { m, asha } = start();
    const before = [m.last(), stateHash(m.stateNow())];
    for (const body of [HALT, RESUME, of("Ravi"), of("Asha"), EVERYBODYS]) {
      expect(m.submit(asha, body), JSON.stringify(body)).toEqual({ ok: false, why: "not allowed", error: "only the operator of this server can do this" });
    }
    expect(m.submit(asha, { ...MINE, participant: "Ravi" })).toEqual({ ok: false, why: "not allowed", error: "these are not your orders. Only the operator can cancel all orders of somebody else" });
    expect([m.last(), stateHash(m.stateNow())]).toEqual(before);
  });

  it("a trader cancels all of his own orders, and nobody else's, also if he is the operator", () => {
    const { m, asha, boss } = start();
    m.submit(boss, buy(97, 1));
    expect(m.answerTo(seqOf(m.submit(asha, MINE)))).toEqual(cancelled([1, 4], [3, 2]));
    expect(openOrders(m)).toEqual(["Boss #5: 1", "Ravi #2: 4"]);
    expect(m.answerTo(seqOf(m.submit(boss, { ...MINE, participant: "Boss" }, true)))).toEqual(cancelled([5, 1]));
    expect(openOrders(m)).toEqual(["Ravi #2: 4"]);
    expect(m.lineOf(m.last())).toContain('"command":{"type":"CancelAll","participant":"Boss"}'); // whoever has the key is a trader, too
  });

  it("the operator has to say whose orders they are, and a name that is not quite right cancels nothing", () => {
    const { m, operator } = start();
    const { ok: _ok, ...refused } = { ok: false, why: "bad request" };
    for (const [body, error] of [
      [{ type: "OperatorCancel" }, "OperatorCancel needs a participant, or everybody: true"],
      [{ type: "OperatorCancel", everybody: false }, "everybody must be true when present"],
      [{ type: "OperatorCancel", everybody: true, participant: "Asha" }, "unexpected field(s): participant"],
      [{ type: "OperatorCancel", participant: 7 }, "participant must be a string"],
      [of("asha"), "nobody has the name asha, but there is Asha"],
      [of("Nobody"), "nobody has the name Nobody"],
      [{ ...HALT, why: "?" }, "unexpected field(s): why"],
      [{ ...HALT, participant: "Nobody" }, "unexpected field(s): participant"],
    ] as const) {
      expect(operator(body), JSON.stringify(body)).toEqual({ ok: false, ...refused, error });
    }
    expect(openOrders(m)).toHaveLength(3);
    expect(m.answerTo(seqOf(operator(of("Boss"))))).toEqual(cancelled()); // he has a name, and no orders
    expect(m.answerTo(seqOf(operator(of("Asha"))))).toEqual(cancelled([1, 4], [3, 2]));
    expect(openOrders(m)).toEqual(["Ravi #2: 4"]);
  });

  it("to put one trader out: take his tokens back, and then cancel his orders. He comes back when the operator gives him a new one", () => {
    const { m, asha, operator } = start();
    const { token } = join(m, "Uma");
    m.submit("Uma" as ParticipantId, buy(95, 1));
    const fresh = m.revoke("Uma" as ParticipantId);
    expect(m.who(token)).toBeUndefined();
    expect(m.join("Uma", token)).toMatchObject({ ok: false, why: "taken" });
    expect(m.answerTo(seqOf(operator(of("Uma"))))).toEqual(cancelled([5, 1]));
    expect(m.submit(asha, buy(96, 1)).ok).toBe(true); // the others go on
    expect(fresh.ok && m.who(fresh.value.token)).toBe("Uma");
  });
});

describe("a halted market", () => {
  it("takes no orders and no amends, but cancels; the limits and the phase can be changed; and after the halt it goes on", () => {
    const { m, asha, ravi, operator } = start();
    const at = seqOf(operator(HALT));
    expect([m.haltedAt(), m.phase()]).toEqual([at, "Continuous"]);
    const reasonOf = (body: object, who = asha) => {
      const seq = seqOf(m.submit(who, body)); // it is in the log, and the engine refuses it
      return answersIn(m)[seq - 1]?.map((o) => (o.type === "Rejected" ? o.reason : o.type));
    };
    expect(reasonOf(buy(98, 1))).toEqual(["market halted"]);
    expect(reasonOf({ type: "NewMarket", side: "Sell", qty: 1 })).toEqual(["market halted"]);
    expect(reasonOf({ type: "Amend", orderId: 1, newTotalQty: 2 })).toEqual(["market halted"]);
    expect(reasonOf({ type: "Cancel", orderId: 2 }, ravi)).toEqual(["Cancelled"]);
    operator({ type: "ConfigSet", config: { maxOrderQty: 3 } });
    expect(m.answerTo(seqOf(operator(HALT)))).toEqual([{ type: "Halted", since: at }]);
    expect(m.answerTo(seqOf(operator(RESUME)))).toEqual([{ type: "Resumed", since: at }]);
    expect(m.answerTo(seqOf(operator(RESUME)))).toEqual([{ type: "Resumed", since: null }]);
    expect(m.haltedAt()).toBe(0);
    expect(reasonOf(buy(98, 3))).toEqual(["Accepted"]);
    expect(reasonOf(buy(98, 4))).toEqual(["risk: order qty above limit"]);
  });

  it("the house does not trade in it either, and starts again after it", () => {
    const { m, operator } = start();
    const house = new House(m, 1);
    house.step();
    operator(EVERYBODYS);
    operator(HALT);
    const last = m.last();
    for (let i = 0; i < 20; i++) house.step();
    expect([m.last(), openOrders(m)]).toEqual([last, []]);
    operator(RESUME);
    house.step();
    expect(openOrders(m).filter((o) => o.startsWith(HOUSE.maker)).length).toBeGreaterThan(5);
  });

  it("a mass cancel is also about the orders of the house", () => {
    const { m, operator } = start();
    new House(m, 1).step();
    const his = openOrders(m).filter((o) => o.startsWith(HOUSE.maker)).length;
    expect(m.answerTo(seqOf(operator(of(HOUSE.maker))))?.at(-1)).toEqual({ type: "AllCancelled", orders: his });
    expect(openOrders(m)).toHaveLength(3);
  });
});

describe("the same request again", () => {
  it("is in the log once and has the same answer, whatever has happened since; without a ref, or with another one, it is a new one", () => {
    const { m, asha, operator } = start();
    const first = seqOf(m.submit(asha, { ...MINE, ref: "stop-1" }));
    const answer = m.answerTo(first);
    m.submit(asha, buy(97, 9));
    for (let i = 0; i < 5; i++) expect(m.submit(asha, { ...MINE, ref: "stop-1" })).toEqual({ ok: true, value: first });
    expect([m.last(), m.answerTo(first)]).toEqual([first + 1, answer]);
    expect(openOrders(m)).toEqual(["Asha #5: 9", "Ravi #2: 4"]); // the order that she has sent since then is still there
    expect(m.answerTo(seqOf(m.submit(asha, { ...MINE, ref: "stop-2" })))).toEqual(cancelled([5, 9]));

    const halt = seqOf(operator({ ...HALT, ref: "h" }));
    operator({ ...RESUME, ref: "r" });
    expect(operator({ ...HALT, ref: "h" })).toEqual({ ok: true, value: halt }); // a late copy does not halt the market again
    expect(m.haltedAt()).toBe(0);
    expect(operator({ ...EVERYBODYS, ref: "h" })).toMatchObject({ ok: false, why: "used" });
    expect(m.submit(asha, { ...buy(90, 1), ref: "stop-1" })).toMatchObject({ ok: false, why: "used" });
  });

  it("the refs of the operator are not the ones of the trader whose orders he cancels, also after a restart", () => {
    const { m, fs, operator } = start();
    const a = seqOf(operator({ ...of("Asha"), ref: "x1" }));
    m.close();
    const again = openMarket(fs);
    const b = seqOf(again.submit("Asha" as ParticipantId, { ...buy(97, 1), ref: "x1" }));
    const c = seqOf(again.submit("Asha" as ParticipantId, { ...MINE, ref: "x2" }));
    expect([b, c]).toEqual([a + 1, a + 2]);
    expect(again.submit("Boss" as ParticipantId, { ...of("Asha"), ref: "x1" }, true)).toEqual({ ok: true, value: a });
    expect(again.submit("Asha" as ParticipantId, { ...MINE, ref: "x2" })).toEqual({ ok: true, value: c });
    again.close();
    expect(openMarket(fs).submit("Asha" as ParticipantId, { ...MINE, ref: "x2" })).toEqual({ ok: true, value: c });
  });

  it("the name of a trader whose first command is a CancelAll is his for good, as after any other command", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    const { who } = join(m, "Uma");
    m.submit(who, { ...MINE, ref: "u1" });
    expect(fs.read(`${DIR}/names.key`)).toContain('"name":"Uma"');
    // The operator can cancel the orders of somebody without giving away or taking his name.
    m.submit(join(m, "Boss").who, of("Uma"), true);
    expect(fs.read(`${DIR}/names.key`)).not.toContain("Boss");
  });
});

describe("after a restart", () => {
  it("the market is still halted, the cancelled orders are gone, and the trades and positions are there: after a crash and after a stop", () => {
    for (const how of ["crash", "stop"] as const) {
      const { m, fs, asha, operator } = start();
      const at = seqOf(operator({ ...HALT, ref: "h" }));
      const gone = seqOf(m.submit(asha, { ...MINE, ref: "c" }));
      const [answer, hash] = [m.answerTo(gone), stateHash(m.stateNow())];
      if (how === "stop") m.close();
      else fs.crash();
      const again = openMarket(fs);
      expect([again.haltedAt(), openOrders(again), stateHash(again.stateNow())]).toEqual([at, ["Ravi #2: 4"], hash]);
      expect(again.stateNow().risk.positions).toEqual(new Map([["Asha", 1], ["Ravi", -1]]));
      // Whoever has lost the answer asks again. The command counts once, and nothing has to be guessed.
      expect(again.submit(asha, { ...MINE, ref: "c" })).toEqual({ ok: true, value: gone });
      expect(again.submit("Boss" as ParticipantId, { ...HALT, ref: "h" }, true)).toEqual({ ok: true, value: at });
      // After a crash the events are gone through again, so the answer is known again. A stop leaves a snapshot, and then only the place is known.
      expect(again.answerTo(gone)).toEqual(how === "crash" ? answer : undefined);
      again.submit(asha, buy(99, 1));
      expect(answersIn(again).at(-1)).toEqual([{ type: "Rejected", orderId: 5, reason: "market halted" }]);
      again.submit("Boss" as ParticipantId, RESUME, true);
      again.submit(asha, buy(99, 1));
      expect(answersIn(again).at(-1)).toEqual([{ type: "Accepted", orderId: 6 }]);
    }
  });

  it("the answers are known again also if the newest snapshot is from another market and recovery has to begin once more", () => {
    const { m, fs, asha, operator } = start();
    operator({ ...HALT, ref: "h" });
    const gone = seqOf(m.submit(asha, { ...MINE, ref: "c" }));
    const other = start(new MemoryFileSystem());
    for (let i = other.m.last(); i < gone; i++) other.operator(RESUME);
    other.m.close(); // writes a snapshot, for as many events as this market has
    const snapshot = other.fs.list(DIR).find((name) => name.startsWith("snap-")) as string;
    fs.crash();
    expect(fs.list(DIR).filter((name) => name.startsWith("snap-"))).toEqual([]);
    fs.create(`${DIR}/${snapshot}`);
    fs.append(`${DIR}/${snapshot}`, other.fs.read(`${DIR}/${snapshot}`) as string);
    const again = openMarket(fs);
    expect(again.recovered().skippedSnapshots).toEqual([`${snapshot}: it was made from another log than the one next to it`]);
    expect([again.haltedAt(), again.answerTo(gone)]).toEqual([gone - 1, cancelled([1, 4], [3, 2])]);
  });

  it("a crash while a mass cancel is written, after any number of bytes: all of the orders are gone or none, and asking again settles it", () => {
    const { m, fs, asha } = start();
    const before = (fs.read(`${DIR}/${LOG_NAME}`) as string).length;
    const orders = openOrders(m);
    const seq = seqOf(m.submit(asha, { ...MINE, ref: "c" }));
    const size = (fs.read(`${DIR}/${LOG_NAME}`) as string).length;
    const seen = { none: 0, all: 0 };
    for (let bytes = before; bytes <= size; bytes++) {
      const disk = fs.copy();
      disk.truncate(`${DIR}/${LOG_NAME}`, bytes);
      const again = openMarket(disk);
      const left = openOrders(again);
      if (bytes < size) expect(left, `${bytes - before} bytes`).toEqual(orders);
      else expect(left).toEqual(["Ravi #2: 4"]);
      bytes < size ? seen.none++ : seen.all++;
      expect(again.submit(asha, { ...MINE, ref: "c" })).toEqual({ ok: true, value: seq }); // the first one if it is there, and otherwise a new one in the same place
      expect(again.answerTo(seq)).toEqual(cancelled([1, 4], [3, 2]));
      expect(openOrders(again)).toEqual(["Ravi #2: 4"]);
    }
    expect(seen).toEqual({ none: size - before, all: 1 });
  });

  it("whoever only has the log comes to the same state, halted or not, and the same answers", () => {
    const { m, asha, operator } = start();
    for (const step of [() => operator(HALT), () => m.submit(asha, MINE), () => operator(EVERYBODYS), () => operator(RESUME)]) {
      const seq = seqOf(step());
      const copy = new Replica();
      expect(copy.absorb(m.read(copy.position()) as LogReply)).toEqual({ ok: true, value: undefined });
      expect([copy.current().haltedAt, stateHash(copy.current())]).toEqual([m.haltedAt(), stateHash(m.stateNow())]);
      expect(answersIn(m)[seq - 1]).toEqual(m.answerTo(seq));
    }
  });
});

describe("when there are too many commands", () => {
  it("a trader whose own program sends without a pause can still cancel all of his orders; this has a limit of its own", () => {
    const { m, asha, clock } = start();
    while (m.submit(asha, buy(97, 1)).ok);
    expect(m.submit(asha, { type: "Cancel", orderId: 1 })).toMatchObject({ ok: false, why: "too fast" });
    for (let i = 0; i < STOPS.burst; i++) expect(m.submit(asha, MINE).ok).toBe(true);
    expect(openOrders(m)).toEqual(["Ravi #2: 4"]);
    expect(m.submit(asha, MINE)).toEqual({ ok: false, why: "too fast", error: "at most 3 times at once, and then one every 2 seconds" });
    clock.ms += 1_999;
    expect(m.submit(asha, MINE).ok).toBe(false);
    clock.ms += 1;
    expect(m.submit(asha, MINE).ok).toBe(true);
  });

  it("the operator has no limit, and his commands are not counted as the ones of a trader", () => {
    const { m, boss, operator } = start();
    for (let i = 0; i < 3 * BURST; i++) expect(operator(i % 2 === 0 ? HALT : RESUME).ok).toBe(true);
    for (let i = 0; i < BURST; i++) expect(m.submit(boss, buy(90, 1)).ok).toBe(true);
    expect(m.submit(boss, buy(90, 1)).ok).toBe(false);
    expect(operator(HALT).ok).toBe(true);
  });

  it("what the operator does counts for no limit of all traders, a trader who cancels all orders for one, and everything else for another one", () => {
    for (const body of [HALT, RESUME, EVERYBODYS, of("Asha"), CLOSED, { type: "ConfigSet", config: {} }]) expect([countsFor(body, true), countsFor(body, false)], JSON.stringify(body)).toEqual(["nothing", "orders"]);
    for (const operator of [true, false]) {
      expect(countsFor(MINE, operator)).toBe("stops");
      for (const body of [buy(1, 1), { type: "Cancel", orderId: 1 }, { type: "Nothing" }, null, 7, [HALT], "Halt"]) expect(countsFor(body, operator), JSON.stringify(body)).toBe("orders");
    }
  });
});

describe("the answers that are kept", () => {
  const event = (seq: number, type = "CancelAll") => ({ seq: seq as SeqNo, ts: 0, command: { type, participant: "Asha" } }) as SequencedEvent;
  const outputs = (n: number) => cancelled(...Array.from({ length: n }, (_, i): [number, number] => [i + 1, 1])) as Output[];

  it("only the ones of these commands; of a very long one only the end, which says how many orders it were", () => {
    const a = new Answers();
    a.keep(event(1, "NewLimit"), outputs(1));
    a.keep(event(2), outputs(MOST_TOLD - 1));
    a.keep(event(3), outputs(MOST_TOLD));
    expect([a.to(1), a.to(2)?.length, a.to(3)]).toEqual([undefined, MOST_TOLD, [{ type: "AllCancelled", orders: MOST_TOLD }]]);
  });

  it("the oldest ones go when all together are too long, and the same one twice counts once", () => {
    const a = new Answers(10, 20);
    for (let seq = 1; seq <= 4; seq++) for (let twice = 0; twice < 2; twice++) a.keep(event(seq), outputs(4)); // five outputs each
    expect([1, 2, 3, 4].map((seq) => a.to(seq)?.length)).toEqual([5, 5, 5, 5]);
    a.keep(event(5), outputs(4));
    expect([1, 2, 3, 4, 5].map((seq) => a.to(seq)?.length)).toEqual([undefined, 5, 5, 5, 5]);
    a.keep(event(6), outputs(9));
    expect([1, 2, 3, 4, 5, 6].map((seq) => a.to(seq)?.length)).toEqual([undefined, undefined, undefined, 5, 5, 10]);
  });
});
