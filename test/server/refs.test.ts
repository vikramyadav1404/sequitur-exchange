// A command that is sent again because its answer got lost (D59): with a ref it is in the market only once.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BURST, type Market } from "../../src/server/market.js";
import { START, type LogReply } from "../../src/server/protocol.js";
import { stateHash } from "../../src/replay/replay.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { commandsArb } from "../gen/commands.js";
import { bodyOf, buy, DIR, join, ManualClock, openMarket, sell } from "../support/server.js";
import { readText } from "../support/text.js";

const events = (m: Market) => (m.read(START) as LogReply).lines.map((l) => JSON.parse(l) as { seq: number; ref?: string; command: { type: string; orderId?: number } });
const used = { ok: false, why: "used", error: "this ref belongs to another command" };

describe("a command that comes again", () => {
  it("with the same ref: nothing happens, and the answer is the seq of the first one, for every kind of command", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    const commands: [object, boolean?][] = [
      [buy(100, 5)],
      [buy(99, 5, { postOnly: true, stp: "CancelBoth" })],
      [{ type: "NewIOC", side: "Buy", price: 9, qty: 1 }],
      [{ type: "NewFOK", side: "Buy", price: 9, qty: 1 }],
      [{ type: "NewMarket", side: "Buy", qty: 2 }],
      [{ type: "Amend", orderId: 1, newTotalQty: 4 }],
      [{ type: "Cancel", orderId: 1 }],
      [{ type: "ConfigSet", config: { maxOrderQty: 50 } }, true],
      [{ type: "PhaseChange", to: "Closed" }, true],
      [buy(100, 5)], // the market is closed, so the engine rejects this; that is an answer, too
    ];
    const first = commands.map(([c, operator], i) => m.submit(who, { ...c, ref: `r${i}` }, operator));
    expect(first).toEqual(commands.map((_, i) => ({ ok: true, value: i + 2 })));
    const log = m.read(START);
    expect(commands.map(([c, operator], i) => m.submit(who, { ref: `r${i}`, ...c }, operator))).toEqual(first);
    expect(m.read(START)).toEqual(log);
    expect(events(m).map((e) => e.ref)).toEqual([undefined, ...commands.map((_, i) => `r${i}`)]);
  });

  it("without a ref it is a new command, as before", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    expect([m.submit(who, buy(100, 5)), m.submit(who, buy(100, 5))]).toEqual([{ ok: true, value: 2 }, { ok: true, value: 3 }]);
    expect(events(m).some((e) => "ref" in e)).toBe(false);
  });

  it("an Amend that is sent twice, with a partial fill in between, leaves what was wanted", () => {
    const left = (ref: object): number | undefined => {
      const m = openMarket();
      const [asha, ravi] = [join(m, "Asha").who, join(m, "Ravi").who];
      m.submit(asha, buy(100, 10));
      const amend = { type: "Amend", orderId: 1, newTotalQty: 5, ...ref };
      m.submit(asha, amend);
      m.submit(ravi, sell(100, 4));
      m.submit(asha, amend);
      return m.book().bids[0]?.orders[0]?.qty;
    };
    expect(left({ ref: "a" })).toBe(1); // 5 wanted, 4 of them sold
    expect(left({})).toBe(1); // also without a ref: 5 lots are the whole order, so the second amend changes nothing (D87)
  });

  it("another command with the same ref is refused, but a ref of somebody else is free, and so is the one of a refused command", () => {
    const m = openMarket();
    const [asha, ravi] = [join(m, "Asha").who, join(m, "Ravi").who];
    expect(m.submit(asha, buy(100, 5, { ref: "a" }))).toEqual({ ok: true, value: 2 });
    for (const other of [buy(100, 6), buy(101, 5), sell(100, 5), buy(100, 5, { postOnly: true }), buy(100, 5, { orderId: 2 }), buy(0, 5), { type: "Cancel", orderId: 1 }, {}]) {
      expect(m.submit(asha, { ...other, ref: "a" })).toEqual(used);
    }
    expect(m.submit(ravi, buy(100, 5, { ref: "a" }))).toEqual({ ok: true, value: 3 });
    expect(m.submit(ravi, { type: "Cancel", orderId: 9, ref: "b" })).toMatchObject({ ok: false, why: "unknown order" });
    expect(m.submit(ravi, { type: "Cancel", orderId: 2, ref: "b" })).toEqual({ ok: true, value: 4 });
  });

  it("the commands of the operator have refs of their own, and nobody else can ask for them", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    const closed = { type: "PhaseChange", to: "Closed", ref: "a" };
    m.submit(who, buy(100, 5, { ref: "a" }));
    expect(m.submit(who, closed, true)).toEqual({ ok: true, value: 3 });
    expect(m.submit(join(m, "Ravi").who, closed, true)).toEqual({ ok: true, value: 3 }); // there is only one operator
    expect(m.submit(who, closed)).toMatchObject({ ok: false, why: "not allowed" });
    expect(m.submit(who, { type: "PhaseChange", to: "PreOpen", ref: "a" }, true)).toEqual(used);
  });

  it("gets its answer also after a power cut, and also when the limit is reached", () => {
    const fs = new MemoryFileSystem();
    const clock = new ManualClock();
    const before = openMarket(fs, clock);
    const { who } = join(before, "Asha");
    const order = buy(100, 5, { ref: "a" });
    const cancel = { type: "Cancel", orderId: 1, ref: "b" };
    before.submit(who, order);
    before.submit(who, cancel);
    before.submit(who, { type: "ConfigSet", config: {}, ref: "a" }, true);
    before.submit(who, buy(99, 1));
    fs.crash(() => 0);
    const m = openMarket(fs, clock);
    expect(m.submit(who, buy(98, 1, { ref: "undefined" }))).toEqual({ ok: true, value: 6 }); // the one before had no ref, not this one
    for (let i = 0; i < BURST; i++) m.submit(who, buy(100, 1));
    const last = m.last();
    expect(m.submit(who, buy(100, 5, { ref: "c" }))).toMatchObject({ ok: false, why: "too fast" });
    expect([m.submit(who, order), m.submit(who, cancel), m.submit(who, { type: "ConfigSet", config: {}, ref: "a" }, true)]).toEqual([2, 3, 4].map((value) => ({ ok: true, value })));
    expect(m.submit(who, buy(101, 5, { ref: "a" }))).toEqual(used);
    expect(m.last()).toBe(last);
  });

  it("a ref that is not a valid one is refused", () => {
    const m = openMarket();
    const { who } = join(m, "Asha");
    for (const bad of ["", "a b", "a".repeat(33), 7, null]) expect(m.submit(who, buy(100, 5, { ref: bad }))).toMatchObject({ ok: false, why: "bad request", error: expect.stringMatching(/^invalid ref: /) });
    expect(m.last()).toBe(1);
  });

  it("whatever several traders send, whenever they repeat it, and when the power goes: a ref is in the log at most once, and every repeat gets the seq of the first one (property)", () => {
    const oneIn = (n: number) => fc.nat(n - 1).map((x) => x === 0);
    const step = fc.record({ ref: fc.integer({ min: 1, max: 12 }), again: fc.option(fc.nat(), { freq: 2, nil: undefined }), wait: fc.nat(400), powerCut: oneIn(15), rush: oneIn(10) });
    const seen = { repeats: 0, afterCut: 0, atLimit: 0, used: 0 };
    fc.assert(
      fc.property(commandsArb({}, 80), fc.array(step, { minLength: 80, maxLength: 80 }), (commands, steps) => {
        const fs = new MemoryFileSystem();
        const clock = new ManualClock();
        let market = openMarket(fs, clock);
        let cutAt = 0;
        const ids = new Map<number, number>();
        const owner = new Map<number, ParticipantId>();
        const nobody = join(market, "Nobody").who;
        const sent: { who: ParticipantId; body: Record<string, unknown> }[] = [];
        const first = new Map<string, { seq: number; body: string }>(); // what the log has to hold, by trader and ref
        commands.forEach((c, i) => {
          const { ref, again, wait, powerCut, rush } = steps[i] as (typeof steps)[number];
          clock.ms += wait;
          if (powerCut) {
            fs.crash(() => 0);
            market = openMarket(fs, clock);
            cutAt = market.last();
          }
          const who = "participant" in c ? c.participant : (owner.get(c.orderId) ?? nobody);
          const isNew = again === undefined || sent.length === 0;
          const message = isNew ? { who, body: { ...bodyOf(c, ids), ref: `${ref}` } } : (sent[again % sent.length] as (typeof sent)[number]);
          sent.push(message);
          if (rush) for (let n = 0; n < BURST; n++) market.submit(message.who, buy(100, 1)); // now the limit is reached
          const key = `${message.who} ${message.body["ref"]}`;
          const before = market.last();
          const known = first.get(key);
          const r = market.submit(message.who, message.body);
          if (known !== undefined) {
            const isSame = known.body === JSON.stringify(message.body);
            expect(r).toEqual(isSame ? { ok: true, value: known.seq } : used);
            expect(market.last()).toBe(before);
            if (isSame) seen.repeats++;
            if (isSame && known.seq <= cutAt) seen.afterCut++;
            if (isSame && rush) seen.atLimit++;
            if (!isSame) seen.used++;
            return;
          }
          expect(market.last()).toBe(r.ok ? before + 1 : before);
          if (!r.ok) return;
          first.set(key, { seq: r.value, body: JSON.stringify(message.body) });
          if (isNew && "participant" in c && !ids.has(c.orderId)) {
            ids.set(c.orderId, events(market).at(-1)?.command.orderId as number);
            owner.set(c.orderId, who);
          }
        });
        const logged = events(market).filter((e) => e.ref !== undefined);
        expect(logged.map((e) => e.seq)).toEqual([...first.values()].map((f) => f.seq));
      }),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 100) },
    );
    for (const [what, n] of Object.entries(seen)) expect(n, what).toBeGreaterThan(20); // every case really occurs
  });
});

describe("a market from before there were refs", () => {
  it("opens with all its orders, names and tokens, and goes on", () => {
    // test/fixtures/market-before-refs was written by that version: nine events of two traders, a snapshot and the key.
    const fs = new MemoryFileSystem();
    for (const name of ["log.ndjson", "names.key", "snap-000000000005.json"]) {
      fs.create(`${DIR}/${name}`);
      fs.append(`${DIR}/${name}`, readText(`test/fixtures/market-before-refs/${name}`));
    }
    const old = fs.read(`${DIR}/log.ndjson`) as string;
    const m = openMarket(fs, undefined, "never used");
    expect(m.recovered()).toMatchObject({ from: "snap-000000000005.json", replayed: 4, truncatedChars: 0, logProblem: undefined });
    expect(stateHash(m.recovered().state)).toBe("60da87043cba469c7c7954a61b20a4e053ef52d95b6a50d267369e139c198987"); // printed by that version
    const asha = m.who("QXNoYQ.lMDXIJjQ5GvlU9EBxfOTnwxWi4Nj3X7aXyEAq7h5m-U") as ParticipantId;
    const ravi = m.who("UmF2aQ.LiChMEe-HUsf-J8STObjCPE_yiE8EQtvgx3kbrX2dI4") as ParticipantId;
    expect([asha, ravi]).toEqual(["Asha", "Ravi"]);
    expect(m.join("Asha", undefined)).toMatchObject({ ok: false, why: "taken" });
    expect(m.submit(asha, buy(101, 1, { ref: "a" }))).toEqual({ ok: true, value: 10 });
    expect(m.submit(asha, buy(101, 1, { ref: "a" }))).toEqual({ ok: true, value: 10 });
    expect(m.submit(ravi, { type: "Cancel", orderId: 4, ref: "a" })).toEqual({ ok: true, value: 11 });
    expect(m.book()).toEqual({ bids: [{ price: 99, orders: [{ orderId: 1, qty: 5, participant: "Asha" }] }], asks: [] });
    expect((fs.read(`${DIR}/log.ndjson`) as string).startsWith(old)).toBe(true);
    expect(events(m).at(-2)?.command.orderId).toBe(7); // ids go on after the last one, which was rejected
  });
});
