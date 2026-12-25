// An order is changed while others trade with it (D87). Requests cross on their way, come twice, or come before the answer to an earlier one.
// Whatever the market sees first: nobody gets more than the whole quantity that he asks for.

import { describe, expect, it } from "vitest";
import { stateHash } from "../../src/replay/replay.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { Rand } from "../../src/sim/rand.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME, recover } from "../../src/storage/recovery.js";
import type { Market } from "../../src/server/market.js";
import type { EngineCommand, ParticipantId, Ref } from "../../src/domain/types.js";
import { buy, DIR, inLog, join, ManualClock, openMarket, sell } from "../support/server.js";

const amend = (newTotalQty: number, more: object = {}) => ({ type: "Amend", orderId: 1, newTotalQty, ...more });
const cancel = { type: "Cancel", orderId: 1 };
/** What Asha has bought: only she buys. */
const bought = (m: Market): number => m.stateNow().risk.positions.get(inLog(m, "Asha")) ?? 0;
const left = (m: Market): number => m.book().bids.flatMap((l) => l.orders).reduce((n, o) => n + o.qty, 0);
const start = (fs = new MemoryFileSystem(), clock = new ManualClock()) => {
  const m = openMarket(fs, clock);
  const [asha, ravi] = [join(m, "Asha").who, join(m, "Ravi").who];
  return { m, fs, clock, asha, ravi, sells: (qty: number) => m.submit(ravi, sell(100, qty, { type: "NewIOC" })) };
};

describe("an amend by the whole quantity", () => {
  it("before the fill, after it, or between two fills: in the end she has what she asked for", () => {
    for (const fills of [[], [5], [2, 3], [1, 1, 1, 1, 1, 1, 1]]) {
      for (let place = 0; place <= fills.length; place++) {
        const { m, asha, sells } = start();
        m.submit(asha, buy(100, 10));
        fills.slice(0, place).forEach(sells);
        m.submit(asha, amend(8));
        fills.slice(place).forEach(sells);
        sells(50); // somebody takes all that is left
        expect([bought(m), left(m)], `amend after ${place} of ${JSON.stringify(fills)}`).toEqual([8, 0]);
      }
    }
  });

  it("asks for less than she has already: a trade stands, but not one lot more is bought", () => {
    const { m, asha, sells } = start();
    m.submit(asha, buy(100, 10));
    sells(6);
    m.submit(asha, amend(3));
    sells(50);
    expect([bought(m), left(m)]).toEqual([6, 0]);
  });

  it("any number of requests in any order, some of them twice: from an amend on she never gets more than it says, or than she had by then (fixed seeds)", () => {
    const seen = { ended: 0, larger: 0, tooLate: 0 };
    for (let seed = 1; seed <= 400; seed++) {
      const rand = new Rand(seed);
      const { m, asha, clock, sells } = start();
      m.submit(asha, buy(100, 10));
      let most = 10; // what she may have in all, as far as the market knows
      const amends = Array.from({ length: rand.int(1, 4) }, () => rand.int(1, 20)).map((whole) => () => {
        const [isThere, had] = [left(m) > 0, bought(m)];
        m.submit(asha, amend(whole, rand.chance(30) ? { newPrice: rand.int(100, 103) } : {}));
        if (isThere) most = Math.max(whole, had);
        if (!isThere) seen.tooLate++;
        else if (whole <= had) seen.ended++;
        else if (whole > 10) seen.larger++;
      });
      const others = Array.from({ length: rand.int(1, 6) }, () => () => void sells(rand.int(1, 6)));
      const once = [...amends, ...others, ...(rand.chance(20) ? [() => void m.submit(asha, cancel)] : [])];
      const onTheWay = [...once, ...once.filter(() => rand.chance(25))]; // some get there twice
      while (onTheWay.length > 0) {
        onTheWay.splice(rand.int(0, onTheWay.length - 1), 1)[0]?.();
        clock.ms += 1_000;
        expect(bought(m), `seed ${seed}, after event ${m.last()}: ${m.lineOf(m.last())}`).toBeLessThanOrEqual(most);
      }
      sells(100);
      expect(bought(m), `seed ${seed}, in the end`).toBeLessThanOrEqual(most);
    }
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(40);
  });

  it("the older amend did not hold this: that is why nobody can send it any more", () => {
    const run = (change: object): number => {
      const ex = DurableExchange.open(new MemoryFileSystem(), DIR, new ManualClock(), { durability: { kind: "per-event" } });
      const send = (c: object) => ex.submit(c as EngineCommand);
      send({ type: "NewLimit", orderId: 1, participant: "Asha", side: "Buy", price: 100, qty: 10 });
      send({ type: "NewIOC", orderId: 2, participant: "Ravi", side: "Sell", price: 100, qty: 5 }); // while her amend is on its way
      send({ type: "Amend", orderId: 1, ...change });
      send({ type: "NewIOC", orderId: 3, participant: "Ravi", side: "Sell", price: 100, qty: 50 });
      return ex.current().risk.positions.get("Asha" as ParticipantId) ?? 0;
    };
    expect([run({ newQty: 8 }), run({ newTotalQty: 8 })]).toEqual([13, 8]); // she wanted 8 instead of 10
  });

  it("the same amend twice, with fills between them and without a ref: nothing comes back", () => {
    const { m, asha, sells } = start();
    m.submit(asha, buy(100, 10));
    m.submit(asha, amend(8));
    sells(6);
    m.submit(asha, amend(8));
    expect([bought(m), left(m)]).toEqual([6, 2]);
    sells(2);
    m.submit(asha, amend(8)); // it is filled now, and stays so
    expect([bought(m), left(m)]).toEqual([8, 0]);
  });

  it("a cancel and an amend cross: nothing is left, whichever comes first, and nothing comes back", () => {
    for (const requests of [[cancel, amend(15)], [amend(15), cancel]]) {
      const { m, asha, sells } = start();
      m.submit(asha, buy(100, 10));
      sells(4);
      for (const r of requests) expect(m.submit(asha, r).ok).toBe(true);
      sells(50);
      expect([bought(m), left(m)]).toEqual([4, 0]);
    }
  });

  it("goes on after a restart, with and without a snapshot: what was filled before still counts", () => {
    for (const withSnapshot of [true, false]) {
      const { m, fs, clock, asha, sells } = start();
      m.submit(asha, buy(100, 10));
      sells(4);
      m.submit(asha, amend(9));
      if (withSnapshot) m.close();
      const again = openMarket(fs, clock); // the first one is gone, as after a crash
      expect([again.recovered().from.startsWith("snap-"), stateHash(again.stateNow())]).toEqual([withSnapshot, stateHash(m.stateNow())]);
      again.submit(asha, amend(6));
      again.submit(join(again, "Mei").who, sell(100, 50, { type: "NewIOC" }));
      expect([bought(again), left(again)]).toEqual([6, 0]);
      expect(stateHash(recover(fs, DIR).state)).toBe(stateHash(again.stateNow()));
    }
  });
});

describe("the older field, newQty", () => {
  it("is refused with a text that says what to send instead, and nothing is written", () => {
    const { m, asha } = start();
    m.submit(asha, buy(100, 10));
    for (const body of [{ newQty: 5 }, { newQty: 5, newPrice: 101 }, { newQty: 5, newTotalQty: 5 }, { newQty: null }]) {
      const r = m.submit(asha, { type: "Amend", orderId: 1, ...body });
      expect(r).toMatchObject({ ok: false, why: "bad request" });
      expect((r as { error: string }).error).toMatch(/newQty is not taken any more: send newTotalQty, the whole order with what it has filled/);
    }
    expect(m.submit(asha, { type: "Amend", orderId: 1 })).toEqual({ ok: false, why: "bad request", error: "Amend needs newPrice or newTotalQty" });
    expect(m.submit(asha, { type: "Cancel", orderId: 1, newQty: 5 })).toEqual({ ok: false, why: "bad request", error: "unexpected field(s): newQty" });
    expect([m.last(), left(m)]).toEqual([2, 10]);
  });

  it("means in an older log what it always meant, and whoever has sent it before the update hears that it is there", () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const older = DurableExchange.open(fs, DIR, clock, { durability: { kind: "per-event" } });
    const send = (c: object, ref?: string) => older.submit(c as EngineCommand, ref as Ref | undefined);
    send({ type: "NewLimit", orderId: 1, participant: "Asha", side: "Buy", price: 100, qty: 10 });
    send({ type: "NewIOC", orderId: 2, participant: "Ravi", side: "Sell", price: 100, qty: 4 });
    send({ type: "Amend", orderId: 1, newQty: 5 }, "a1"); // 5 left, 9 in all
    const m = openMarket(fs, clock);
    const asha = "Asha" as ParticipantId;
    expect([bought(m), left(m)]).toEqual([4, 5]);
    // Her page got no answer, and sends the same request again.
    expect(m.submit(asha, { type: "Amend", orderId: 1, newQty: 5, ref: "a1" })).toEqual({ ok: true, value: 3 });
    expect(m.submit(asha, { type: "Amend", orderId: 1, newQty: 5, ref: "a2" })).toMatchObject({ ok: false, why: "bad request" });
    m.submit(asha, amend(7)); // of which 4 are filled
    expect([bought(m), left(m), m.last()]).toEqual([4, 3, 4]);
    expect(fs.read(`${DIR}/${LOG_NAME}`)?.split("\n").filter((l) => l.includes('"newQty":5')).length).toBe(1); // the record is as it was
  });
});
