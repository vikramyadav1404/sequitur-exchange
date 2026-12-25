// Whoever is gone and has asked for it: his orders are cancelled (D94). Never before his time is over, never if he has not asked, and not because this
// program itself stood still; and always when his time is over and he has an open order that he could cancel himself.

import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Absent, isTime, LEAST_S, MOST_S, TICK_MS, TOLD_LATE_MS, type Send } from "../../src/server/absent.js";
import { createMarketServer } from "../../src/server/http.js";
import { UNUSED_NAME_MS, type Market } from "../../src/server/market.js";
import { KEY_NAME, newKey } from "../../src/server/names.js";
import { Rand } from "../../src/sim/rand.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { buy, DIR, join, ManualClock, openMarket, sell } from "../support/server.js";
import { three, type Machine } from "../support/machines.js";

const ordersOf = (m: Market, who: ParticipantId): number => [...m.book().bids, ...m.book().asks].flatMap((l) => l.orders).filter((o) => o.participant === who).length;
/** Lets the answers of a cancel come back. */
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

/** A market, somebody who looks after it, and a time that only the test moves. */
function setUp(fs = new MemoryFileSystem(), clock = new ManualClock()) {
  const market = openMarket(fs, clock);
  const time = { ms: 0 };
  const cancelled: string[] = [];
  const names = () => new Map(market.pseudonyms().map((p) => [p.participant, p.name]));
  const absent = new Absent(market, { now: () => time.ms, onCancelled: (who, seq) => cancelled.push(`${names().get(who)} at ${time.ms / 1_000} s, event ${seq}`) });
  const send: Send = async (who, body) => market.submit(who, body);
  /** So many seconds go by, with a look at everybody in each of them. */
  const wait = async (seconds: number, isInCharge = true) => {
    for (let s = 0; s < seconds; s++) {
      time.ms += TICK_MS;
      clock.ms += TICK_MS;
      absent.tick(isInCharge, send);
      await settle();
    }
  };
  return { fs, clock, market, time, absent, cancelled, send, wait };
}

describe("a trader who is gone", () => {
  it("keeps his orders for ever if he has not asked for anything", async () => {
    const { market, absent, cancelled, wait } = setUp();
    const { who } = join(market, "Asha");
    market.submit(who, buy(90, 1));
    absent.heard(who);
    await wait(2 * MOST_S);
    expect([market.cancelAfter(who), ordersOf(market, who), cancelled]).toEqual([{ cancelAfter: 0 }, 1, []]);
  });

  it("loses them when his time is over, not earlier and once; the others keep theirs, and the log says that he was gone", async () => {
    const { market, absent, cancelled, wait } = setUp();
    const [asha, ravi, mei] = ["Asha", "Ravi", "Mei"].map((name) => join(market, name).who) as [ParticipantId, ParticipantId, ParticipantId];
    for (const who of [asha, ravi, mei]) market.submit(who, buy(90, 1));
    market.submit(asha, sell(110, 2));
    for (const who of [asha, ravi]) expect(market.setCancelAfter(who, 30)).toEqual({ ok: true, value: { cancelAfter: 30 } });
    await wait(1);
    for (let i = 0; i < 4; i++) {
      absent.heard(ravi); // he polls every 20 seconds, and she was heard for the last time now
      if (i === 0) absent.heard(asha);
      await wait(20);
    }
    const last = market.last();
    expect(cancelled).toEqual([`Asha at 31 s, event ${last}`]);
    expect([asha, ravi, mei].map((who) => ordersOf(market, who))).toEqual([0, 1, 1]);
    expect(JSON.parse(market.lineOf(last))).toMatchObject({ ref: expect.stringMatching(/^disconnected-\w+$/), command: { type: "CancelAll", participant: asha } });
    expect(market.answerTo(last)?.at(-1)).toEqual({ type: "AllCancelled", orders: 2 });
    await wait(200); // she has nothing left, so nothing more is written about her; and by now Ravi is gone, too
    expect([market.last(), cancelled.length]).toEqual([last + 1, 2]);
    // She comes back, and it is still on.
    absent.heard(asha);
    market.submit(asha, buy(91, 1));
    await wait(29);
    expect(ordersOf(market, asha)).toBe(1);
    await wait(2);
    expect(ordersOf(market, asha)).toBe(0);
  });

  it("whatever the times are: nobody loses an order who was heard in his time, and nobody keeps one two seconds after it (fixed seeds)", async () => {
    let cancels = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const rand = new Rand(seed);
      const { market, time, clock, absent, send } = setUp();
      const traders = Array.from({ length: 4 }, (_, i) => ({ who: join(market, `T${i}`).who, seconds: rand.pick([0, 10, 25, 60]), heard: 0, every: rand.int(2, 40) }));
      for (const t of traders) if (t.seconds > 0) market.setCancelAfter(t.who, t.seconds);
      absent.tick(true, send);
      for (let step = 0; step < 300; step++) {
        const gap = rand.int(400, 1_900); // the clock of a busy program is not exact
        time.ms += gap;
        clock.ms += gap;
        for (const t of traders) {
          if (rand.int(1, t.every) === 1) {
            absent.heard(t.who);
            t.heard = time.ms;
            if (ordersOf(market, t.who) === 0) market.submit(t.who, buy(90, 1));
          }
        }
        const before = traders.map((t) => ordersOf(market, t.who));
        absent.tick(true, send);
        await settle();
        for (const [i, t] of traders.entries()) {
          const [had, has, gone] = [before[i] as number, ordersOf(market, t.who), time.ms - t.heard];
          if (has < had) cancels++;
          if (has < had) expect(t.seconds > 0 && gone >= t.seconds * 1_000, `seed ${seed}, step ${step}`).toBe(true);
          if (t.seconds > 0 && gone >= (t.seconds + 2) * 1_000) expect(has, `seed ${seed}, step ${step}`).toBe(0);
        }
      }
    }
    expect(cancels).toBeGreaterThan(200);
  });

  it("begins anew whenever somebody begins to count, and when he turns it on again: what was heard before that is worth nothing", async () => {
    const { market, absent, send, wait } = setUp();
    const { who } = join(market, "Asha");
    market.submit(who, sell(110, 1)); // a sell order is an order, too
    market.setCancelAfter(who, 30);
    await wait(25);
    await wait(100, false); // another machine leads in the meantime
    await wait(30);
    expect(ordersOf(market, who)).toBe(1);
    absent.heard(who);
    market.setCancelAfter(who, 0);
    await wait(100);
    market.setCancelAfter(who, 30);
    await wait(30);
    expect(ordersOf(market, who)).toBe(1);
    await wait(1);
    expect(ordersOf(market, who)).toBe(0);
    absent.tick(true, send);
  });

  it("is not gone because this program stood still: in that time it could hear nobody", async () => {
    const { market, time, absent, send, wait } = setUp();
    const { who } = join(market, "Asha");
    market.submit(who, buy(90, 1));
    market.setCancelAfter(who, 30);
    await wait(10);
    time.ms += 8 * 60 * 60_000; // the computer was asleep over night
    absent.tick(true, send);
    await settle();
    expect(ordersOf(market, who)).toBe(1);
    await wait(18); // 10 seconds before it, 2 that count for the night, and these
    expect(ordersOf(market, who)).toBe(1);
    await wait(3);
    expect(ordersOf(market, who)).toBe(0);
  });

  it("can lose nothing in the part of an auction in which nobody can cancel; when it is over the rest is cancelled", async () => {
    const { market, cancelled, wait } = setUp();
    const [asha, boss] = [join(market, "Asha").who, join(market, "Boss").who];
    const phase = (to: string, more: object = {}) => market.submit(boss, { type: "PhaseChange", to, ...more }, true);
    phase("AuctionInput", { referencePrice: 100, bandPercent: 10 });
    market.submit(asha, buy(95, 1));
    market.submit(asha, { type: "NewMarket", side: "Buy", qty: 3 }); // waits for the uncross, and is an open order, too
    market.setCancelAfter(asha, 10);
    phase("AuctionNoCancel");
    const last = market.last();
    await wait(60);
    expect([market.last(), cancelled]).toEqual([last, []]); // and it does not try again and again
    phase("Closed");
    await wait(1);
    expect([ordersOf(market, asha), cancelled.length]).toEqual([0, 1]);
    // With only an at-auction order it is the same as long as cancels are allowed. In a halt they are.
    phase("PreOpen"), phase("Continuous"), phase("AuctionInput", { referencePrice: 100, bandPercent: 10 });
    market.submit(asha, { type: "NewMarket", side: "Buy", qty: 3 });
    market.submit(boss, { type: "Halt" }, true);
    expect(market.canCancelNow(asha)).toBe(true);
    await wait(1);
    expect([market.canCancelNow(asha), cancelled.length]).toEqual([false, 2]);
  });

  it("if the cancel does not get through, it is sent again, but never two at the same moment", async () => {
    const { market, time, absent, cancelled } = setUp();
    const { who } = join(market, "Asha");
    market.submit(who, buy(90, 1));
    market.setCancelAfter(who, 10);
    const sent: ((a: { ok: false; why: "no leader"; error: string }) => void)[] = [];
    const slow: Send = () => new Promise((done) => sent.push(done));
    const tick = async (send: Send) => ((time.ms += 1_000), absent.tick(true, send), settle());
    for (let i = 0; i < 25; i++) await tick(slow);
    expect(sent).toHaveLength(1);
    sent[0]?.({ ok: false, why: "no leader", error: "x" });
    await settle();
    await tick(() => Promise.reject(new Error("the line is dead")));
    expect([ordersOf(market, who), cancelled]).toEqual([1, []]);
    await tick(async (w, body) => market.submit(w, body));
    expect([ordersOf(market, who), cancelled.length]).toEqual([0, 1]);
  });
});

describe("that somebody has asked for it", () => {
  it("is known after a crash; whoever counts from then on gives him his whole time again", async () => {
    const first = setUp();
    const { who, token } = join(first.market, "Asha");
    first.market.submit(who, buy(90, 1));
    first.market.setCancelAfter(who, 30);
    await first.wait(29);
    first.fs.crash();
    const again = setUp(first.fs, first.clock);
    expect([again.market.cancelAfter(who), again.market.who(token)]).toEqual([{ cancelAfter: 30 }, who]);
    await again.wait(29);
    expect(ordersOf(again.market, who)).toBe(1);
    await again.wait(3);
    expect(ordersOf(again.market, who)).toBe(0);
    // Off again, and that lasts, too.
    again.market.setCancelAfter(who, 0);
    again.fs.crash();
    expect(setUp(again.fs, again.clock).market.timers().size).toBe(0);
  });

  it("belongs to him and not to the name: it survives new tokens and a new key, and nobody inherits it", () => {
    const { fs, clock, market } = setUp();
    const asha = join(market, "Asha").who;
    market.setCancelAfter(asha, 60); // she has never sent a command; from now on the name is hers for good all the same
    market.revoke(asha);
    market.submit("Old" as ParticipantId, buy(80, 1)); // in the log with his name, from before D91
    market.setCancelAfter("Old" as ParticipantId, 90);
    const timers = new Map([[asha, 60], ["Old", 90]]);
    expect(market.timers()).toEqual(timers);
    fs.crash();
    newKey(fs, DIR, () => "another key");
    const later = openMarket(fs, clock);
    expect(later.timers()).toEqual(timers);
    // Without a command in the log the name can go to somebody else after a restart, and he has not asked for anything.
    const other = join(later, "Asha").who;
    expect([other === asha, later.timers()]).toEqual([false, new Map([["Old", 90]])]);
    expect(openMarket(fs, clock).timers()).toEqual(new Map([["Old", 90]]));
    // The same for a name that nobody has used for an hour.
    const mei = join(later, "Mei").who;
    clock.ms += UNUSED_NAME_MS;
    expect([join(later, "Mei").who === mei, later.timers().size]).toEqual([false, 1]);
  });

  it("is a line of its own in names.key: another number, or one that makes no sense, changes nothing else", () => {
    const { fs, clock, market } = setUp();
    const { who, token } = join(market, "Asha");
    market.submit(who, buy(90, 1));
    market.setCancelAfter(who, 60);
    const file = `${DIR}/${KEY_NAME}`;
    expect((fs.read(file) as string).split("\n").at(-1)).toBe('{"name":"Asha","cancelAfter":60}');
    fs.append(file, '\n{"name":"Asha","cancelAfter":9}\n{"name":"Asha","cancelAfter":"30"}\n{"cancelAfter":30}\n{"name":"Asha","cancelAfter":3');
    const again = openMarket(fs, clock);
    expect([again.cancelAfter(who), again.who(token)]).toEqual([{ cancelAfter: 60 }, who]);
    expect([0, LEAST_S, 61, MOST_S].map(isTime)).toEqual([true, true, true, true]);
    expect([1, LEAST_S - 1, MOST_S + 1, 30.5, -30, NaN, Infinity, "30", null, undefined, true].map(isTime)).toEqual(Array(11).fill(false));
  });
});

describe("on three machines", () => {
  const market = (m: Machine): Market => m.ledger.market;
  function watched(keep?: number) {
    const machines = three(keep);
    const time = { ms: 0 };
    const send = (m: Machine): Send => (who, body) => new Promise((done) => m.desk.submit(who, body, false, done));
    const absents = machines.map((m) => new Absent(market(m), { now: () => time.ms, later: TOLD_LATE_MS }));
    const wait = async (seconds: number, leader: Machine, ...followers: Machine[]) => {
      for (let s = 0; s < seconds; s++) {
        time.ms += TICK_MS;
        leader.clock.ms += TICK_MS;
        machines.forEach((m, i) => absents[i]?.tick(m === leader, send(m)));
        await settle();
        for (const f of followers) f.ask(leader);
        await settle();
      }
    };
    return { machines, absents, time, wait };
  }

  it("only the leader counts; the others tell it whom they have heard; and the next leader knows who has asked, and gives everybody his time again", async () => {
    const { machines: [one, two, last], absents: [atOne, atTwo], wait } = watched();
    const joined = one.desk.join("Asha", undefined);
    const asha = (joined.ok ? joined.value.participant : "") as ParticipantId;
    let answer: unknown;
    one.desk.cancelAfter(asha, 20, (a) => (answer = a));
    expect([answer, market(one).timers().size]).toEqual([undefined, 0]); // it does not count before it is confirmed
    for (const m of [two, last]) m.follow(one);
    expect(answer).toEqual({ ok: true, value: { cancelAfter: 20 } });
    for (const m of [one, two, last]) expect([market(m).timers(), market(m).pseudonyms()], `machine ${m.nr}`).toEqual([new Map([[asha, 20]]), [{ participant: asha, name: "Asha" }]]);
    one.order(asha, buy(90, 1));
    for (const m of [two, last]) m.follow(one);
    // She is connected to machine 2, which hears her every 15 seconds and says so.
    for (let i = 0; i < 4; i++) {
      atTwo?.heard(asha);
      await wait(2, one, two, last);
      await atTwo?.tell(async (heard) => heard.forEach(([who, ago]) => atOne?.heard(who, ago)));
      await wait(13, one, two, last);
    }
    expect(ordersOf(market(one), asha)).toBe(1);
    // Machine 1 is lost, and she with it. The next leader begins to count.
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    await wait(20, two, last);
    expect(ordersOf(market(two), asha)).toBe(1);
    await wait(4, two, last);
    expect([ordersOf(market(two), asha), ordersOf(market(last), asha)]).toEqual([0, 0]);
    expect(two.events().at(-1)).toContain(`"command":{"type":"CancelAll","participant":"${asha}"}`);
    one.restart();
    one.follow(two);
    expect([one.events(), market(one).timers()]).toEqual([two.events(), new Map([[asha, 20]])]);
  });

  it("somebody who is heard at the last moment by another machine keeps his orders, although the leader hears of it when his time is over", async () => {
    const { machines: [one, two, last], absents: [atOne, atTwo], wait } = watched();
    const asha = "Asha" as ParticipantId;
    one.desk.submit(asha, buy(90, 1), false, () => {});
    one.desk.cancelAfter(asha, 10, () => {});
    for (const m of [two, last]) m.follow(one);
    await wait(1, one, two, last);
    await wait(10, one, two, last);
    atTwo?.heard(asha, 100); // 0.1 s before the end
    atTwo?.heard(asha, 9_000); // what is older changes nothing
    await wait(1, one, two, last);
    await atTwo?.tell(async (heard) => heard.forEach(([who, ago]) => atOne?.heard(who, ago)));
    await wait(10, one, two, last);
    expect(ordersOf(market(one), asha)).toBe(1);
    await wait(2, one, two, last);
    expect(ordersOf(market(one), asha)).toBe(0);
  });

  it("a machine that can't reach the leader tells it later what it has heard, with the right age; what it has told is not told again", async () => {
    const { machines: [one, two], absents: [, atTwo], time } = watched();
    one.desk.submit("Asha" as ParticipantId, buy(90, 1), false, () => {});
    one.desk.cancelAfter("Asha" as ParticipantId, 60, () => {});
    two.follow(one);
    atTwo?.heard("Asha" as ParticipantId);
    atTwo?.heard("Nobody" as ParticipantId); // has not asked for anything
    const told: unknown[] = [];
    await atTwo?.tell(() => Promise.reject(new Error("no line")));
    for (let i = 0; i < 3; i++) (time.ms += 1_000), atTwo?.tick(false, async () => ({ ok: true, value: 1 }));
    await atTwo?.tell(async (heard) => told.push(heard));
    await atTwo?.tell(async (heard) => told.push(heard));
    expect(told).toEqual([[["Asha", 3_000]]]);
    // While the leader has not answered yet nothing else is sent, and what is heard in the meantime comes after it.
    const answers: (() => void)[] = [];
    const slow = (heard: unknown) => (told.push(heard), new Promise<void>((done) => answers.push(done)));
    atTwo?.heard("Asha" as ParticipantId);
    const first = atTwo?.tell(slow);
    time.ms += 1_000;
    atTwo?.heard("Asha" as ParticipantId);
    await atTwo?.tell(slow);
    expect(told).toHaveLength(2);
    answers[0]?.();
    await first;
    time.ms += 1_000;
    const second = atTwo?.tell(slow);
    answers[1]?.();
    await second;
    expect(told).toEqual([[["Asha", 3_000]], [["Asha", 0]], [["Asha", 1_000]]]);
  });

  it("an empty machine that takes the place of another one learns it from the leader", () => {
    const { machines: [one, two, last] } = watched(2);
    one.desk.submit("Asha" as ParticipantId, buy(90, 1), false, () => {});
    one.desk.cancelAfter("Asha" as ParticipantId, 60, () => {});
    for (const m of [two, last]) m.follow(one);
    for (let k = 0; k < 9; k++) one.order("Ravi", buy(80, 1)), [two, last].forEach((m) => m.follow(one));
    two.replace();
    two.hear(one, last);
    two.follow(one);
    expect(market(two).timers()).toEqual(new Map([["Asha", 60]]));
  });
});

// ---------- over HTTP ----------

let stop: (() => void) | undefined;
afterEach(() => stop?.());

describe("over HTTP", () => {
  it("a trader asks for it himself, for himself; what makes no sense is refused; and every request with his token is a sign of life, but not the end of a long wait", async () => {
    const market = openMarket();
    const heard: ParticipantId[] = [];
    const server = createMarketServer({ market, page: "<!doctype html>", operatorKey: "o".repeat(32), onError: (e) => { throw e; }, waitMs: 60, onHeard: (who) => heard.push(who) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    stop = () => (server.close(), server.closeAllConnections());
    const { who, token } = join(market, "Asha");
    const other = join(market, "Ravi").who;
    const ask = async (method: string, path: string, body?: unknown, auth: string | undefined = token) => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method, headers: { ...(auth === undefined || auth === "" ? {} : { authorization: `Bearer ${auth}` }), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return [res.status, await res.json()];
    };
    const alive = (body: unknown, auth?: string) => ask("POST", "/api/alive", body, auth);
    expect(await alive({})).toEqual([200, { cancelAfter: 0 }]);
    expect(await alive({ cancelAfter: 60 })).toEqual([200, { cancelAfter: 60 }]);
    expect([await alive({}), market.timers()]).toEqual([[200, { cancelAfter: 60 }], new Map([[who, 60]])]);
    for (const cancelAfter of [5, 601, "60", 30.5, -1, null]) expect(await alive({ cancelAfter })).toEqual([400, { why: "bad request", error: "cancelAfter is a whole number of seconds from 10 to 600, or 0 for never" }]);
    expect(await alive({ cancelafter: 30 })).toEqual([400, { why: "bad request", error: "unexpected field(s): cancelafter" }]); // or he would think that it is on
    expect((await alive({ cancelAfter: 30, participant: other }))[0]).toBe(400);
    expect((await alive({ cancelAfter: 30 }, ""))[0]).toBe(401);
    expect(market.timers()).toEqual(new Map([[who, 60]]));
    // All of his windows hear it with the log, and nobody else does.
    const inLog = async (auth: string, query = "after=0") => ((await ask("GET", `/api/log?${query}`, undefined, auth))[1] as { cancelAfter?: number }).cancelAfter;
    expect([await inLog(token), await inLog(token, "after=0&online=2"), await inLog(join(market, "Mei").token), await inLog("")]).toEqual([60, 60, undefined, undefined]);
    expect(await alive({ cancelAfter: 0 })).toEqual([200, { cancelAfter: 0 }]);
    expect(await inLog(token)).toBeUndefined();
    // Setting it costs as much as a command, asking for it nothing.
    const codes = new Set<number>();
    for (let i = 0; i < 50; i++) expect((await alive({ cancelAfter: 0 }))[0]).toBe(200); // it is off already, so nothing is written
    for (let i = 0; i < 30; i++) codes.add((await alive({ cancelAfter: 20 + i }))[0] as number);
    expect(codes).toEqual(new Set([200, 429]));
    expect((await alive({}))[0]).toBe(200);

    heard.length = 0;
    const crc = JSON.parse(market.lineOf(1)).crc as string;
    for (const [method, path, body] of [["GET", `/api/log?after=1&crc=${crc}`], ["GET", "/api/state"], ["POST", "/api/orders", buy(90, 1)], ["POST", "/api/alive", {}]] as const) {
      await ask(method, path, body);
      expect(heard.splice(0), path).toEqual([who]); // once, also for the one that has waited
    }
    await ask("GET", "/api/log?after=0", undefined, "");
    await ask("POST", "/api/alive", {}, `${token}x`);
    expect(heard).toEqual([]);
  });
});
