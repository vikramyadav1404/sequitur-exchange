// The operator halts the market and cancels orders, and a trader cancels all of his own (D88): who may do it, what the answer says, and what is
// left after a repeated request, a restart or a crash. What the engine does then is in test/stories/halt.stories.test.ts.

import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { Answers, MOST_TOLD } from "../../src/server/answers.js";
import { House } from "../../src/server/house.js";
import { createMarketServer, type HttpOptions } from "../../src/server/http.js";
import { BURST, countsFor, HOUSE, STOPS, type Market } from "../../src/server/market.js";
import type { LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { Rand } from "../../src/sim/rand.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME } from "../../src/storage/recovery.js";
import { stateHash } from "../../src/replay/replay.js";
import { isNewOrder, type Output, type ParticipantId, type SeqNo, type SequencedEvent } from "../../src/domain/types.js";
import { AN_HOUR, buy, DIR, join, ManualClock, openMarket, readsOf, sell } from "../support/server.js";

const HALT = { type: "Halt" };
const RESUME = { type: "Resume" };
const MINE = { type: "CancelAll" };
const EVERYBODYS = { type: "OperatorCancel", everybody: true };
const of = (participant: string) => ({ type: "OperatorCancel", participant });
const CLOSED = { type: "PhaseChange", to: "Closed" };

/** With the names of the traders, which only the market knows: in the book there are pseudonyms (D91). */
const openOrders = (m: Pick<Market, "book"> & Partial<Pick<Market, "pseudonyms">>): string[] => {
  const names = new Map(m.pseudonyms?.().map(({ participant, name }) => [participant, name]));
  const { bids, asks } = m.book();
  return [...bids, ...asks].flatMap((l) => l.orders.map((o) => `${names.get(o.participant) ?? o.participant} #${o.orderId}: ${o.qty}`));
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
    const { m, asha, ravi } = start();
    const before = [m.last(), stateHash(m.stateNow())];
    for (const body of [HALT, RESUME, of(ravi), of(asha), of("Ravi"), EVERYBODYS]) {
      expect(m.submit(asha, body), JSON.stringify(body)).toEqual({ ok: false, why: "not allowed", error: "only the operator of this server can do this" });
    }
    expect(m.submit(asha, { ...MINE, participant: ravi })).toEqual({ ok: false, why: "not allowed", error: "these are not your orders. Only the operator can cancel all orders of somebody else" });
    expect([m.last(), stateHash(m.stateNow())]).toEqual(before);
  });

  it("a trader cancels all of his own orders, and nobody else's, also if he is the operator", () => {
    const { m, asha, boss } = start();
    m.submit(boss, buy(97, 1));
    expect(m.answerTo(seqOf(m.submit(asha, MINE)))).toEqual(cancelled([1, 4], [3, 2]));
    expect(openOrders(m)).toEqual(["Boss #5: 1", "Ravi #2: 4"]);
    expect(m.answerTo(seqOf(m.submit(boss, { ...MINE, participant: boss }, true)))).toEqual(cancelled([5, 1]));
    expect(openOrders(m)).toEqual(["Ravi #2: 4"]);
    expect(m.lineOf(m.last())).toContain(`"command":{"type":"CancelAll","participant":"${boss}"}`); // whoever has the key is a trader, too
  });

  it("the operator has to say whose orders they are, and a name that is not quite right cancels nothing", () => {
    const { m, asha, boss, operator } = start();
    m.submit("Uma" as ParticipantId, buy(80, 1)); // from before D91: she is in the log with her name
    const { ok: _ok, ...refused } = { ok: false, why: "bad request" };
    for (const [body, error] of [
      [{ type: "OperatorCancel" }, "OperatorCancel needs a participant, or everybody: true"],
      [{ type: "OperatorCancel", everybody: false }, "everybody must be true when present"],
      [{ type: "OperatorCancel", everybody: true, participant: asha }, "unexpected field(s): participant"],
      [{ type: "OperatorCancel", participant: 7 }, "participant must be a string"],
      [of("uma"), "nobody has the name uma, but there is Uma"],
      [of(asha.toLowerCase()), `nobody has the name ${asha.toLowerCase()}, but there is ${asha}`],
      [of("Asha"), `Asha is ${asha} in the log: send that`],
      [of("asha"), `asha is ${asha} in the log: send that`],
      [of("Nobody"), "nobody has the name Nobody"],
      [{ ...HALT, why: "?" }, "unexpected field(s): why"],
      [{ ...HALT, participant: "Nobody" }, "unexpected field(s): participant"],
    ] as const) {
      expect(operator(body), JSON.stringify(body)).toEqual({ ok: false, ...refused, error });
    }
    expect(openOrders(m)).toHaveLength(4);
    expect(m.answerTo(seqOf(operator(of(boss))))).toEqual(cancelled()); // he has a name, and no orders
    expect(m.answerTo(seqOf(operator(of("Uma"))))).toEqual(cancelled([5, 1]));
    expect(m.answerTo(seqOf(operator(of(asha))))).toEqual(cancelled([1, 4], [3, 2]));
    expect(openOrders(m)).toEqual(["Ravi #2: 4"]);
  });

  it("to put one trader out: take his tokens back, and then cancel his orders. He comes back when the operator gives him a new one", () => {
    const { m, asha, operator } = start();
    const { token, who: uma } = join(m, "Uma");
    m.submit(uma, buy(95, 1));
    const fresh = m.revoke("Uma" as ParticipantId);
    expect(m.who(token)).toBeUndefined();
    expect(m.join("Uma", token)).toMatchObject({ ok: false, why: "taken" });
    expect(m.answerTo(seqOf(operator(of(uma))))).toEqual(cancelled([5, 1]));
    expect(m.submit(asha, buy(96, 1)).ok).toBe(true); // the others go on
    expect(fresh.ok && m.who(fresh.value.token)).toBe(uma);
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

  it("is about orders and nothing else: everybody can sign in, and the operator can take back tokens", () => {
    const { m, operator } = start();
    operator(HALT);
    const last = m.last();
    const { token, who: uma } = join(m, "Uma");
    const fresh = m.revoke("Uma" as ParticipantId);
    expect([m.who(token), fresh.ok && m.who(fresh.value.token), m.last()]).toEqual([undefined, uma, last]);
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
    const { m, fs, asha, boss, operator } = start();
    const a = seqOf(operator({ ...of(asha), ref: "x1" }));
    m.close();
    const again = openMarket(fs);
    const b = seqOf(again.submit(asha, { ...buy(97, 1), ref: "x1" }));
    const c = seqOf(again.submit(asha, { ...MINE, ref: "x2" }));
    expect([b, c]).toEqual([a + 1, a + 2]);
    expect(again.submit(boss, { ...of(asha), ref: "x1" }, true)).toEqual({ ok: true, value: a });
    expect(again.submit(asha, { ...MINE, ref: "x2" })).toEqual({ ok: true, value: c });
    again.close();
    expect(openMarket(fs).submit(asha, { ...MINE, ref: "x2" })).toEqual({ ok: true, value: c });
  });

  it("the name of a trader whose first command is a CancelAll is his for good, as after any other command", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    const { who } = join(m, "Uma");
    m.submit(who, { ...MINE, ref: "u1" });
    expect(fs.read(`${DIR}/names.key`)).toContain('"name":"Uma"');
    // The operator can cancel the orders of somebody without giving away or taking his name.
    m.submit(join(m, "Boss").who, of(who), true);
    expect(fs.read(`${DIR}/names.key`)).not.toContain("Boss");
  });
});

describe("after a restart", () => {
  it("the market is still halted, the cancelled orders are gone, and the trades and positions are there: after a crash and after a stop", () => {
    for (const how of ["crash", "stop"] as const) {
      const { m, fs, asha, ravi, boss, operator } = start();
      const at = seqOf(operator({ ...HALT, ref: "h" }));
      const gone = seqOf(m.submit(asha, { ...MINE, ref: "c" }));
      const [answer, hash] = [m.answerTo(gone), stateHash(m.stateNow())];
      if (how === "stop") m.close();
      else fs.crash();
      const again = openMarket(fs);
      expect([again.haltedAt(), openOrders(again), stateHash(again.stateNow())]).toEqual([at, ["Ravi #2: 4"], hash]);
      expect(again.stateNow().risk.positions).toEqual(new Map([[asha, 1], [ravi, -1]]));
      // Whoever has lost the answer asks again. The command counts once, and nothing has to be guessed.
      expect(again.submit(asha, { ...MINE, ref: "c" })).toEqual({ ok: true, value: gone });
      expect(again.submit(boss, { ...HALT, ref: "h" }, true)).toEqual({ ok: true, value: at });
      // After a crash the events are gone through again, so the answer is known again. A stop leaves a snapshot, and then only the place is known.
      expect(again.answerTo(gone)).toEqual(how === "crash" ? answer : undefined);
      again.submit(asha, buy(99, 1));
      expect(answersIn(again).at(-1)).toEqual([{ type: "Rejected", orderId: 5, reason: "market halted" }]);
      again.submit(boss, RESUME, true);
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

  it("a disk that takes only a part of the record, or can't say that it is safe: nobody hears that it counts, and after the next start it does or it does not, and asking again settles it", () => {
    const seen = new Set<string>();
    for (const [body, operator] of [[MINE, false], [EVERYBODYS, true], [HALT, true]] as const) {
      for (const taken of [0, 1, 60, Infinity]) {
        const { m, fs, clock, asha } = start();
        const sound = openMarket(fs.copy(), clock); // the same market on a good disk
        const states = [stateHash(sound.stateNow())];
        const seq = seqOf(sound.submit(asha, { ...body, ref: "x" }, operator));
        states.push(stateHash(sound.stateNow()));

        const append = fs.append.bind(fs);
        if (taken === Infinity) fs.failNextFsync = true;
        else fs.append = (path, data, at) => {
          append(path, data.slice(0, taken), at);
          throw new Error("no space left on device");
        };
        expect(() => m.submit(asha, { ...body, ref: "x" }, operator)).toThrow(/no space|fsync/);
        expect([m.answerTo(seq), stateHash(m.stateNow())]).toEqual([undefined, states[0]]); // nobody has seen anything of it
        expect(() => m.submit(asha, { ...body, ref: "x" }, operator)).toThrow("open it again");

        const afterPowerCut = fs.copy();
        afterPowerCut.crash();
        for (const [when, disk] of [["the program started again", fs.copy()], ["a power cut", afterPowerCut]] as const) {
          const again = openMarket(disk, clock);
          const counts = states.indexOf(stateHash(again.stateNow()));
          expect(counts, `${body.type}, ${taken} characters, ${when}`).not.toBe(-1);
          seen.add(`${counts === 1 ? "it counts" : "it does not"} after ${when}`);
          expect(again.submit(asha, { ...body, ref: "x" }, operator)).toEqual({ ok: true, value: seq });
          expect([again.last(), again.answerTo(seq), stateHash(again.stateNow())]).toEqual([seq, sound.answerTo(seq), states[1]]);
          disk.crash(); // whoever has the answer now can rely on it
          expect(stateHash(openMarket(disk, clock).stateNow())).toBe(states[1]);
        }
      }
    }
    expect(seen).toEqual(new Set(["it does not after the program started again", "it does not after a power cut", "it counts after the program started again"]));
  });

  it("the log says what the operators have done, when, and with which ref, and nothing of what was refused. The guide has the command that shows it", () => {
    const { fs, m, clock, asha, operator } = start();
    const [t, seq] = [clock.ms, m.last()];
    const did = (body: object) => (clock.ms++, operator(body));
    did({ ...HALT, ref: "vikram-halt-1" });
    did({ ...of(asha), ref: "vikram-2" });
    m.submit(asha, buy(95, 1)); // refused by the engine, but no operator has sent it
    m.submit(asha, { ...HALT, ref: "mine" }); // she is no operator
    did(of("Asha")); // this is not how she is in the log
    did({ ...HALT, ref: "vikram-halt-1" }); // the same one again
    did({ type: "ConfigSet", config: {} });
    did({ ...CLOSED, ref: "ravi-3" });
    did({ ...RESUME, ref: "ravi-4" });
    m.submit(asha, MINE);
    const guide = readFileSync("docs/halt.md", "utf8");
    const pattern = /^grep -E '(.+)' data\/market\/log\.ndjson$/m.exec(guide)?.[1] as string;
    const lines = (fs.read(`${DIR}/${LOG_NAME}`) as string).split("\n").filter((line) => new RegExp(pattern).test(line));
    expect(lines.map((line) => JSON.parse(line)).slice(1)).toMatchObject([ // the first one is the beginning of the market, with its limits
      { seq: seq + 1, ts: t + 1, ref: "vikram-halt-1", command: { type: "Halt" } },
      { seq: seq + 2, ts: t + 2, ref: "vikram-2", command: { type: "OperatorCancel", participant: asha } },
      { seq: seq + 4, ts: t + 5, command: { type: "ConfigSet", config: {} } },
      { seq: seq + 5, ts: t + 6, ref: "ravi-3", command: { type: "PhaseChange", to: "Closed" } },
      { seq: seq + 6, ts: t + 7, ref: "ravi-4", command: { type: "Resume" } },
    ]);
    expect(lines).toHaveLength(6);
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

// ---------- over HTTP ----------

const KEY = "the-operators-key-0123456789abcdef";
let stop: (() => void) | undefined;
afterEach(() => stop?.());

type Reply = { readonly status: number; readonly body: Record<string, unknown> };
async function serve(more: Partial<HttpOptions> = {}) {
  const { m, clock, asha, ravi, boss } = start();
  const server = createMarketServer({ market: m, page: "<!doctype html>", operatorKey: KEY, onError: (e) => { throw e; }, waitMs: AN_HOUR, ...more });
  const reads = readsOf(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  stop = () => {
    server.close();
    server.closeAllConnections();
  };
  const { port } = server.address() as AddressInfo;
  const tokens = Object.fromEntries(["Asha", "Ravi", "Boss"].map((name) => [name, m.tokenFor(name as ParticipantId).token]));
  const inLog: Readonly<Record<"Asha" | "Ravi", ParticipantId>> = { Asha: asha, Ravi: ravi };
  const ask = async (method: string, path: string, headers: Record<string, string>, body?: object): Promise<Reply> => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const send = (who: string, body: object, key?: string) => ask("POST", "/api/orders", { authorization: `Bearer ${tokens[who]}`, ...(key === undefined ? {} : { "x-operator": key }) }, body);
  return { m, clock, port, tokens, inLog, boss, reads, send, status: async () => (await ask("GET", "/api/status", {})).body };
}

describe("over HTTP", () => {
  it("the status says to everybody if the market is halted, and since which event", async () => {
    const { m, send, status } = await serve();
    expect(await status()).toEqual({ market: "sequitur", last: 5, online: 0, phase: "Continuous", halted: null, accounts: { newNames: "open", passwords: true } });
    expect((await send("Boss", HALT, KEY)).body).toMatchObject({ seq: 6, answer: [{ type: "Halted", since: 6 }] });
    expect(await status()).toMatchObject({ last: 6, phase: "Continuous", halted: 6 });
    await send("Boss", CLOSED, KEY);
    expect(await status()).toMatchObject({ phase: "Closed", halted: 6 });
    expect((await send("Boss", RESUME, KEY)).body["answer"]).toEqual([{ type: "Resumed", since: 6 }]);
    expect(await status()).toMatchObject({ last: m.last(), halted: null });
  });

  it("a machine that is behind the others says at which place the command is, but not what it has done; and its status says how far it has got itself", async () => {
    const refused = { ok: false, why: "full", error: "no" } as const;
    const { send, status } = await serve({ desk: { submit: async () => ({ ok: true, value: 9 }), join: async () => refused, revoke: async () => refused, cancelAfter: async () => refused, register: async () => refused, setPassword: async () => refused } }); // the leader has it at place 9
    expect(await send("Boss", HALT, KEY)).toEqual({ status: 200, body: { seq: 9, lines: [], last: 5, online: expect.any(Number) } });
    expect(await status()).toMatchObject({ last: 5, halted: null }); // so this is not about event 9
  });

  it("without the operator's key, or with a wrong one, a trader gets 403, and nobody gets a word more than that", async () => {
    const { m, inLog, send } = await serve();
    for (const key of [undefined, "", KEY.slice(1), `${KEY}x`]) {
      for (const body of [HALT, RESUME, of(inLog.Ravi), EVERYBODYS]) {
        expect(await send("Asha", body, key), `${key} ${JSON.stringify(body)}`).toEqual({ status: 403, body: { why: "not allowed", error: "only the operator of this server can do this" } });
      }
    }
    expect((await send("Asha", { ...MINE, participant: inLog.Ravi })).status).toBe(403);
    expect((await send("nobody", HALT, KEY)).status).toBe(401); // the key alone is not enough: everybody who sends something has a name
    expect([m.last(), openOrders(m).length]).toEqual([5, 3]);
  });

  it("the answer names every order that was cancelled, only to the one who has asked, and again if he asks again", async () => {
    const { m, send } = await serve();
    const first = await send("Asha", { ...MINE, ref: "c1" });
    expect(first).toMatchObject({ status: 200, body: { seq: 6, answer: cancelled([1, 4], [3, 2]) } });
    await send("Asha", buy(97, 1));
    expect((await send("Asha", { ...MINE, ref: "c1" })).body).toMatchObject({ seq: 6, answer: first.body["answer"] });
    expect((await send("Ravi", { ...MINE, ref: "c1" })).body).toMatchObject({ seq: 8, answer: cancelled([2, 4]) }); // a ref is only good for its owner
    expect("answer" in (await send("Asha", buy(97, 1))).body).toBe(false);
    expect((await send("Boss", { ...EVERYBODYS, ref: "c1" }, KEY)).body).toMatchObject({ seq: 10, answer: cancelled([5, 1], [6, 1]) });
    expect(openOrders(m)).toEqual([]);
  });

  it("orders that arrive while the market is halted: every one before it counts, every one after it is refused, and each sender hears the truth", async () => {
    const { m, clock, send } = await serve({ limits: { orders: { burst: 10_000, perSecond: 10_000 } } });
    const sent: Promise<Reply>[] = [];
    let halt: Promise<Reply> | undefined;
    for (let i = 0; i < 60; i++) {
      clock.ms += 250; // so that nobody is too fast
      sent.push(send(i % 2 === 0 ? "Asha" : "Ravi", i % 2 === 0 ? buy(98, 1) : sell(101, 1)));
      if (i === 25) halt = send("Boss", HALT, KEY);
      if (i % 7 === 0) await sent.at(-1);
    }
    const at = (await (halt as Promise<Reply>)).body["seq"] as number;
    const seqs = (await Promise.all(sent)).map((r) => r.body["seq"] as number);
    expect(new Set([...seqs, at]).size).toBe(61); // everybody has a place of his own
    const answers = answersIn(m);
    for (const seq of seqs) expect(answers[seq - 1]?.map((o) => (o.type === "Rejected" ? o.reason : o.type)), `event ${seq}, halted at ${at}`).toEqual([seq < at ? "Accepted" : "market halted"]);
    expect(seqs.filter((seq) => seq < at).length).toBeGreaterThan(5);
    expect(seqs.filter((seq) => seq > at).length).toBeGreaterThan(5);
  });

  it("orders, trades, mass cancels and two operators overtake each other: every lot is traded, cancelled or open, and nothing that came before a mass cancel is left after it", async () => {
    const many = { burst: 10_000, perSecond: 1 };
    const errors: unknown[] = [];
    const { m, clock, port, tokens, inLog } = await serve({ limits: { orders: many, stops: many }, onError: (e) => errors.push(e) });
    const rand = new Rand(1);
    /** The server has the beginning of the request. A command counts when all of it is there, so the order of the `end`s is what matters. */
    const begin = async (who: string, body: object, key?: string) => {
      const headers = { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json", expect: "100-continue", ...(key === undefined ? {} : { "x-operator": key }) };
      const req = request({ port, method: "POST", path: "/api/orders", headers });
      req.flushHeaders();
      await once(req, "continue");
      const reply = once(req, "response").then(async ([res]) => ({ status: res.statusCode, body: await json(res) }) as Reply);
      return { reply, end: () => req.end(JSON.stringify(body)) };
    };
    const next = () => {
      clock.ms += 3_000; // so that nobody is too fast
      const [who, other] = rand.pick([["Asha", "Ravi"], ["Ravi", "Asha"]] as const);
      if (rand.chance(75)) return begin(who, rand.pick([buy, sell])(rand.int(98, 102), rand.int(1, 9)));
      return rand.chance(40) ? begin(who, MINE) : begin(rand.pick(["Boss", "Boss 2"]), rand.pick([of(inLog[who]), of(inLog[other]), EVERYBODYS, HALT, RESUME, RESUME]), KEY);
    };
    tokens["Boss 2"] = join(m, "Boss 2").token;
    const replies: Reply[] = [];
    for (let i = 0; i < 40; i++) {
      const begun = await Promise.all(Array.from({ length: 12 }, next));
      for (const left = [...begun]; left.length > 0; ) left.splice(rand.int(0, left.length - 1), 1).forEach((r) => r.end());
      replies.push(...(await Promise.all(begun.map((r) => r.reply))));
    }
    expect(errors).toEqual([]);
    expect(new Set(replies.map((r) => r.status))).toEqual(new Set([200]));
    const places = replies.map((r) => r.body["seq"] as number);
    expect(new Set(places).size).toBe(replies.length); // each has one of its own
    expect(places.filter((seq, i) => seq < (places[i - 1] ?? 0)).length).toBeGreaterThan(100); // and it is seldom the one behind the request before it

    const copy = new Replica();
    const told: (readonly Output[] | undefined)[] = [undefined];
    const orders = new Map<number, { readonly lots: number; traded: number; cancelled: number[] }>();
    const order = (id: number) => orders.get(id) as NonNullable<ReturnType<typeof orders.get>>;
    const seen = { fills: 0, refused: 0, cancels: 0, operatorCancels: 0 };
    expect(copy.absorb(m.read(copy.position()) as LogReply, ({ command }, outputs) => {
      told.push(isNewOrder(command) ? undefined : outputs);
      for (const o of outputs) {
        if (o.type === "Accepted" && isNewOrder(command)) orders.set(o.orderId, { lots: command.qty, traded: 0, cancelled: [] });
        if (o.type === "Cancelled") order(o.orderId).cancelled.push(o.remainingQty);
        if (o.type === "Fill") for (const id of [o.makerId, o.takerId]) order(id).traded += o.qty;
        if (o.type === "Fill") seen.fills++;
        if (o.type === "Rejected" && o.reason === "market halted") seen.refused++;
      }
      if (command.type !== "CancelAll" && command.type !== "OperatorCancel") return;
      const left = openOrders({ book: () => copy.current().book.snapshot() });
      const whose = command.type === "OperatorCancel" && command.everybody === true ? "" : `${command.participant} `;
      expect(left.filter((o) => o.startsWith(whose))).toEqual([]);
      if (outputs.length > 1) seen[command.type === "CancelAll" ? "cancels" : "operatorCancels"]++;
    }).ok).toBe(true);
    const open = new Map(openOrders(m).map((text) => (/#(\d+): (\d+)$/.exec(text) as RegExpExecArray).slice(1).map(Number) as [number, number]));
    for (const [id, { lots, traded, cancelled }] of orders) {
      expect(cancelled.length, `order ${id}`).toBeLessThan(2);
      expect(traded + (cancelled[0] ?? 0) + (open.get(id) ?? 0), `order ${id}`).toBe(lots);
    }
    for (const { body } of replies) expect(body["answer"], `event ${body["seq"]}`).toEqual(told[body["seq"] as number]);
    for (const n of Object.values(seen)) expect(n, JSON.stringify(seen)).toBeGreaterThan(9);
  });

  it("one program that sends without a pause does not use up the limit of all traders, and the operator gets through in any case (B47)", async () => {
    const { m, send } = await serve({ now: () => 0, limits: { orders: { burst: BURST + 5, perSecond: 1 } } });
    const got = [];
    for (let i = 0; i < 4 * BURST; i++) got.push((await send("Asha", buy(90, 1))).status);
    expect(got.filter((s) => s === 200).length).toBe(BURST - 2); // two of hers were sent before
    // What was refused is in no log, so the others still have their share.
    for (let i = 0; i < 7; i++) expect((await send("Ravi", sell(101, 1))).status).toBe(200);
    expect((await send("Ravi", sell(101, 1))).body).toEqual({ why: "too fast", error: "this server gets too many commands" });
    // Now all of it is used up. Whoever wants to stop something is not held back by that.
    expect((await send("Asha", MINE)).body).toMatchObject({ answer: expect.arrayContaining([{ type: "AllCancelled", orders: BURST }]) });
    expect((await send("Boss", HALT, KEY)).status).toBe(200);
    expect((await send("Boss", EVERYBODYS, KEY)).status).toBe(200);
    expect([openOrders(m), m.haltedAt() > 0]).toEqual([[], true]);
  });

  it("a program that sends the same request again and again does not use it up either: it is in the log once, so it counts once (B47)", async () => {
    const { m, send } = await serve({ now: () => 0, limits: { orders: { burst: 5, perSecond: 1 }, stops: { burst: 2, perSecond: 1 } } });
    const last = m.last();
    for (let i = 0; i < 40; i++) expect(await send("Asha", buy(90, 1, { ref: "again" }))).toMatchObject({ status: 200, body: { seq: last + 1 } });
    for (let i = 0; i < 40; i++) expect(await send("Asha", { ...MINE, ref: "stop" })).toMatchObject({ status: 200, body: { seq: last + 2 } });
    // The operator's commands count for nothing, so there is nothing to give back for them.
    for (let i = 0; i < 3; i++) expect(await send("Boss", { ...RESUME, ref: "go-on" }, KEY)).toMatchObject({ status: 200, body: { seq: last + 3 } });
    expect((await send("Boss", of("Nobody"), KEY)).status).toBe(400);
    for (let i = 0; i < 4; i++) expect((await send("Ravi", sell(101, 1))).status).toBe(200); // four of the five are left
    expect((await send("Ravi", sell(101, 1))).status).toBe(429);
  });

  it("many traders who cancel all of their orders at once can't flood the log either, and they are not in the way of the orders or of the operator", async () => {
    const { m, send } = await serve({ now: () => 0, limits: { orders: { burst: 2, perSecond: 1 }, stops: { burst: 2, perSecond: 1 } } });
    const full = { status: 429, body: { why: "too fast", error: "this server gets too many commands" } };
    expect([(await send("Asha", MINE)).status, (await send("Ravi", MINE)).status]).toEqual([200, 200]);
    const last = m.last();
    expect([await send("Boss", MINE, KEY), await send("Asha", MINE)]).toEqual([full, full]);
    expect(m.last()).toBe(last);
    expect([(await send("Asha", buy(90, 1))).status, (await send("Asha", buy(90, 1))).status, (await send("Asha", buy(90, 1))).status]).toEqual([200, 200, 429]);
    expect((await send("Boss", EVERYBODYS, KEY)).body).toMatchObject({ answer: expect.arrayContaining([{ type: "AllCancelled", orders: 2 }]) });
  });

  it("a program at the operator's own address that asks without a pause does not keep him out either, and a wrong key does not help it (B49)", async () => {
    const { m, port, tokens, send, status } = await serve({ now: () => 0, limits: { requests: { burst: 5, perSecond: 1 } } });
    const got = [];
    for (let i = 0; i < 9; i++) got.push((await send("Asha", buy(90, 1))).status);
    expect(got).toEqual([200, 200, 200, 200, 200, 429, 429, 429, 429]);
    const full = { status: 429, body: { why: "too fast", error: "too many requests from this address" } };
    expect([await send("Asha", MINE), await send("Boss", HALT), await send("Boss", HALT, `${KEY}x`), await send("Boss", HALT, "x".repeat(KEY.length))]).toEqual([full, full, full, full]);
    for (let i = 0; i < 20; i++) expect((await send("Boss", i % 2 === 0 ? HALT : RESUME, KEY)).status).toBe(200);
    expect((await send("Boss", EVERYBODYS, KEY)).status).toBe(200);
    expect(openOrders(m)).toEqual([]);
    // He also sees what happens: his page asks for the news with the key.
    const news = await fetch(`http://127.0.0.1:${port}/api/log?after=0&crc=00000000`, { headers: { authorization: `Bearer ${tokens["Boss"]}`, "x-operator": KEY } });
    expect(((await news.json()) as LogReply).last).toBe(m.last());
    expect(await status()).toEqual(full.body); // and without the key it is still full
  });

  it("a command that was refused for any other reason does not count either, and one that nobody can confirm does", async () => {
    const why = { now: "bad request" as "bad request" | "not confirmed" };
    const desk = { submit: async () => ({ ok: false as const, why: why.now, error: "no" }), join: async () => ({ ok: false as const, why: "full" as const, error: "no" }), revoke: async () => ({ ok: false as const, why: "full" as const, error: "no" }), cancelAfter: async () => ({ ok: false as const, why: "full" as const, error: "no" }), register: async () => ({ ok: false as const, why: "full" as const, error: "no" }), setPassword: async () => ({ ok: false as const, why: "full" as const, error: "no" }) };
    const { send } = await serve({ desk, now: () => 0, limits: { orders: { burst: 2, perSecond: 1 } } });
    for (let i = 0; i < 10; i++) expect((await send("Asha", buy(90, 1))).status).toBe(400);
    why.now = "not confirmed"; // it may have been written down
    expect([(await send("Asha", buy(90, 1))).status, (await send("Asha", buy(90, 1))).status, (await send("Asha", buy(90, 1))).status]).toEqual([503, 503, 429]);
  });

  it("a request whose body comes slowly does not outlive the token that it was sent with (B48)", async () => {
    const { m, port, tokens, inLog, boss, reads, send } = await serve();
    const slow = async (path: string, body: object): Promise<string> => {
      const text = `          ${JSON.stringify(body)}`;
      const socket = connect(port, "127.0.0.1");
      const closed = once(socket, "close");
      await once(socket, "connect");
      let got = "";
      socket.on("data", (d) => (got += String(d)));
      const begin = `POST ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nAuthorization: Bearer ${tokens["Asha"]}\r\nContent-Length: ${text.length}\r\n\r\n${text.slice(0, 9)}`;
      socket.write(begin);
      await reads(socket, begin.length); // the server has the headers now, and waits for the rest
      m.revoke(inLog.Asha);
      m.submit(boss, of(inLog.Asha), true);
      socket.write(text.slice(9));
      await closed;
      return got;
    };
    for (const [path, body] of [["/api/orders", buy(97, 9)], ["/api/revoke", {}]] as const) {
      tokens["Asha"] = m.tokenFor("Asha" as ParticipantId).token;
      expect((await send("Asha", buy(96, 1))).status).toBe(200); // it is good
      expect(await slow(path, body)).toMatch(/^HTTP\/1\.1 401 [\s\S]*send the token that/);
      expect(openOrders(m).filter((o) => o.startsWith("Asha"))).toEqual([]);
    }
  });
});
