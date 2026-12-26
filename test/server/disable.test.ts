// The operator disables a trader (D92): who may do it, what the trader gets to hear, and what is left of it after a repeated request, a restart, a
// crash and a change of the leader. What the engine does then is in test/stories/disable.stories.test.ts.

import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { House } from "../../src/server/house.js";
import { createMarketServer } from "../../src/server/http.js";
import { BURST, HOUSE, type Market } from "../../src/server/market.js";
import type { LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { verdict } from "../../src/server/sender.js";
import { stateHash } from "../../src/replay/replay.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME } from "../../src/storage/recovery.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { AN_HOUR, buy, DIR, join, ManualClock, openMarket, sell } from "../support/server.js";

const off = (participant: string, more: object = {}) => ({ type: "Disable", participant, ...more });
const on = (participant: string, more: object = {}) => ({ type: "Enable", participant, ...more });
const ordersOf = (m: Market, who: ParticipantId): number => [...m.book().bids, ...m.book().asks].flatMap((l) => l.orders).filter((o) => o.participant === who).length;
const seqOf = (r: ReturnType<Market["submit"]>): number => {
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const LOG = `${DIR}/${LOG_NAME}`;
/** Asha has two orders, Ravi one, and the operator has a name, too. */
function start(fs = new MemoryFileSystem(), clock = new ManualClock()) {
  const m = openMarket(fs, clock);
  const [asha, ravi, boss] = [join(m, "Asha"), join(m, "Ravi"), join(m, "Boss").who];
  for (const [who, body] of [[asha.who, buy(99, 5)], [asha.who, buy(98, 2)], [ravi.who, sell(102, 4)]] as const) m.submit(who, body);
  return { m, fs, clock, asha: asha.who, token: asha.token, ravi: ravi.who, boss, operator: (body: object) => m.submit(boss, body, true) };
}

describe("to disable a trader", () => {
  it("is for the operator only, has to say exactly who, and nothing of a refused request is in the log", () => {
    const { m, asha, ravi, operator } = start();
    const before = [m.last(), stateHash(m.stateNow())];
    for (const body of [off(asha), on(asha), off(ravi)]) expect(m.submit(ravi, body)).toEqual({ ok: false, why: "not allowed", error: "only the operator of this server can do this" });
    for (const [body, error] of [
      [off("Asha"), `Asha is ${asha} in the log: send that`],
      [off(asha.toLowerCase()), `nobody has the name ${asha.toLowerCase()}, but there is ${asha}`],
      [on("Nobody"), "nobody has the name Nobody"],
      [{ type: "Disable" }, "missing field(s): participant"],
      [off(asha, { everybody: true }), "unexpected field(s): everybody"],
    ] as const) expect(operator(body), JSON.stringify(body)).toEqual({ ok: false, why: "bad request", error });
    expect([m.last(), stateHash(m.stateNow())]).toEqual(before);
  });

  it("is one event: his orders are gone, he is told since when, and what he goes on sending fills neither the log nor his limit; the others trade on", () => {
    const { m, asha, ravi, token, operator } = start();
    const at = seqOf(operator(off(asha)));
    expect(m.answerTo(at)).toEqual([{ type: "Disabled", since: at }, { type: "Cancelled", orderId: 1, remainingQty: 5 }, { type: "Cancelled", orderId: 2, remainingQty: 2 }, { type: "AllCancelled", orders: 2 }]);
    const no = { ok: false, why: "disabled", error: `the operator has disabled you since event ${at}` };
    for (let i = 0; i < 2 * BURST; i++) for (const body of [buy(99, 1), { type: "Cancel", orderId: 1 }, { type: "Amend", orderId: 2, newTotalQty: 1 }, { type: "CancelAll" }]) expect(m.submit(asha, body)).toEqual(no);
    expect([m.last(), ordersOf(m, asha), m.disabledSince(asha), m.disabledSince(ravi)]).toEqual([at, 0, at, undefined]);
    expect(m.submit(ravi, buy(97, 1)).ok).toBe(true);
    // He still sees the market with his token. Nobody takes that away with this.
    expect(m.who(token)).toBe(asha);
    // Everybody has the log, so everybody comes to the same state.
    const copy = new Replica();
    expect(copy.absorb(m.read(copy.position()) as LogReply).ok).toBe(true);
    expect([stateHash(copy.current()), copy.current().disabled.get(asha)]).toEqual([stateHash(m.stateNow()), at]);
    expect(m.answerTo(seqOf(operator(on(asha))))).toEqual([{ type: "Enabled", since: at }]);
    expect([m.submit(asha, buy(99, 1)).ok, ordersOf(m, asha)]).toEqual([true, 1]);
  });

  it("counts once if the answer got lost, and a late copy of it does not put him out again", () => {
    const { m, asha, operator } = start();
    const at = seqOf(operator(off(asha, { ref: "d1" })));
    const answer = m.answerTo(at);
    expect([operator(off(asha, { ref: "d1" })), m.answerTo(at)]).toEqual([{ ok: true, value: at }, answer]);
    seqOf(operator(on(asha, { ref: "e1" })));
    expect(operator(off(asha, { ref: "d1" }))).toEqual({ ok: true, value: at });
    expect(m.disabledSince(asha)).toBeUndefined();
    expect(operator(on(asha, { ref: "d1" }))).toMatchObject({ ok: false, why: "used" });
  });

  it("does not hide from him what has become of an order that he had sent before: the same request again has its old answer", () => {
    const { m, asha, operator } = start();
    const first = seqOf(m.submit(asha, buy(97, 1, { ref: "mine" })));
    operator(off(asha));
    expect(m.submit(asha, buy(97, 1, { ref: "mine" }))).toEqual({ ok: true, value: first });
    expect(m.submit(asha, buy(97, 1, { ref: "new" }))).toMatchObject({ ok: false, why: "disabled" });
    // This answer is about now, and not about the order: a copy of it that comes later could get in. So his page asks on, and does not call it refused.
    expect(verdict({ status: 403, body: { why: "disabled", error: "x" } })).toBeUndefined();
    expect(verdict({ status: 403, body: { why: "not allowed", error: "x" } })).toEqual({ kind: "refused", error: "x" });
  });

  it("works for somebody who has a name and never sent a command, also when he is enabled after a restart and nobody knows his name any more", () => {
    const { m, fs, clock, boss, operator } = start();
    const { who: uma, token } = join(m, "Uma");
    const at = seqOf(operator(off(uma)));
    fs.crash();
    const again = openMarket(fs, clock);
    expect(again.pseudonyms().map((p) => p.name)).not.toContain("Uma");
    expect([again.who(token), again.submit(uma, buy(90, 1))]).toEqual([uma, { ok: false, why: "disabled", error: `the operator has disabled you since event ${at}` }]);
    const later = openMarket(fs, clock);
    expect(later.submit(boss, on(uma.toLowerCase()), true)).toMatchObject({ ok: false, error: `nobody has the name ${uma.toLowerCase()}, but there is ${uma}` });
    expect(later.submit(boss, on(uma), true).ok).toBe(true);
    expect([later.who(token), later.submit(uma, buy(90, 1)).ok]).toEqual([uma, true]);
  });

  it("does not take the operator's own rights, if he disables the name that he trades under", () => {
    const { m, boss, operator } = start();
    m.submit(boss, buy(90, 1));
    operator(off(boss));
    expect([ordersOf(m, boss), m.submit(boss, buy(90, 1), true)]).toEqual([0, { ok: false, why: "disabled", error: "the operator has disabled you since event 6" }]);
    expect([operator({ type: "Halt" }).ok, operator({ type: "Resume" }).ok, operator(on(boss)).ok, m.submit(boss, buy(90, 1)).ok]).toEqual([true, true, true, true]);
  });

  it("stops the traders of the house, too, without a line in the log for every step that they would take", () => {
    const { m, operator } = start();
    const house = new House(m, 1);
    house.step();
    expect(ordersOf(m, HOUSE.maker)).toBeGreaterThan(5);
    operator(off(HOUSE.maker));
    operator(off(HOUSE.taker));
    const last = m.last();
    for (let i = 0; i < 30; i++) house.step();
    expect([m.last(), ordersOf(m, HOUSE.maker)]).toEqual([last, 0]);
    operator(on(HOUSE.maker));
    house.step();
    expect(ordersOf(m, HOUSE.maker)).toBeGreaterThan(5);
  });

  it("lasts: after a stop with a snapshot, after a crash, and in the state that a new page begins with", () => {
    for (const how of ["stop", "crash"] as const) {
      const { m, fs, clock, asha } = start();
      const { who: boss } = join(m, "Boss 2");
      const at = seqOf(m.submit(boss, off(asha, { ref: "d" }), true));
      if (how === "stop") m.close();
      else fs.crash();
      const again = openMarket(fs, clock);
      expect([again.disabledSince(asha), stateHash(again.stateNow())], how).toEqual([at, stateHash(m.stateNow())]);
      expect(again.startState()).toMatchObject({ disabled: [[asha, at]] });
      expect(again.submit(asha, buy(99, 1))).toMatchObject({ ok: false, why: "disabled" });
      expect(again.submit(boss, off(asha, { ref: "d" }), true)).toEqual({ ok: true, value: at });
    }
  });

  it("a crash while it is written, after any number of bytes: he is out and his orders are gone, or neither", () => {
    const { m, fs, clock, asha, operator } = start();
    const before = (fs.read(LOG) as string).length;
    const at = seqOf(operator(off(asha, { ref: "d" })));
    const size = (fs.read(LOG) as string).length;
    const seen = new Set<string>();
    for (let bytes = before; bytes <= size; bytes++) {
      const disk = fs.copy();
      disk.truncate(LOG, bytes);
      const again = openMarket(disk, clock);
      seen.add(`${again.disabledSince(asha) ?? "not"} disabled, ${ordersOf(again, asha)} orders`);
      expect(again.submit(join(again, "Boss 3").who, off(asha, { ref: "d" }), true)).toEqual({ ok: true, value: at }); // asking again settles it
      expect([again.disabledSince(asha), ordersOf(again, asha), stateHash(again.stateNow())]).toEqual([at, 0, stateHash(m.stateNow())]);
    }
    expect(seen).toEqual(new Set(["not disabled, 2 orders", `${at} disabled, 0 orders`]));
  });

  it("is in the log with its time and its ref. The guide has the command that shows it", () => {
    const { fs, clock, asha, operator } = start();
    clock.ms += 7;
    const at = seqOf(operator(off(asha, { ref: "vikram-1" })));
    seqOf(operator(on(asha, { ref: "ravi-2" })));
    const pattern = /^grep -E '(.+)' data\/market\/log\.ndjson$/m.exec(readFileSync("docs/halt.md", "utf8"))?.[1] as string;
    const lines = (fs.read(LOG) as string).split("\n").filter((line) => new RegExp(pattern).test(line)).map((line) => JSON.parse(line) as object);
    expect(lines.slice(1)).toMatchObject([
      { seq: at, ts: clock.ms, ref: "vikram-1", command: { type: "Disable", participant: asha } },
      { seq: at + 1, ts: clock.ms, ref: "ravi-2", command: { type: "Enable", participant: asha } },
    ]);
  });
});

// ---------- over HTTP ----------

const KEY = "the-operators-key-0123456789abcdef";
let stop: (() => void) | undefined;
afterEach(() => stop?.());

describe("over HTTP", () => {
  it("only the key disables somebody; he gets 403 with the reason, also when many of his orders are on their way; and he still gets the log", async () => {
    const { m, clock, asha, ravi, token, boss } = start();
    const server = createMarketServer({ market: m, page: "<!doctype html>", operatorKey: KEY, onError: (e) => { throw e; }, waitMs: AN_HOUR });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    stop = () => (server.close(), server.closeAllConnections());
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = async (who: ParticipantId, body: object, key?: string) => {
      const res = await fetch(`${base}/api/orders`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${m.tokenFor(who).token}`, ...(key === undefined ? {} : { "x-operator": key }) }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    for (const key of [undefined, "", `${KEY}x`]) for (const body of [off(asha), on(asha)]) expect((await send(ravi, body, key)).status).toBe(403);
    expect(m.disabledSince(asha)).toBeUndefined();
    const sent = Array.from({ length: 12 }, () => ((clock.ms += 1_000), send(asha, buy(97, 1))));
    const put = send(boss, off(asha, { ref: "d1" }), KEY);
    const more = Array.from({ length: 12 }, () => ((clock.ms += 1_000), send(asha, buy(97, 1))));
    const { body } = await put;
    const at = body["seq"] as number;
    const answer = body["answer"] as { type: string; orders?: number }[];
    expect([answer[0], answer.at(-1)?.type]).toEqual([{ type: "Disabled", since: at }, "AllCancelled"]);
    for (const r of await Promise.all([...sent, ...more])) {
      if (r.status === 200) expect(r.body["seq"]).toBeLessThan(at); // it was in before, and is cancelled now
      else expect(r).toEqual({ status: 403, body: { why: "disabled", error: `the operator has disabled you since event ${at}` } });
    }
    expect([ordersOf(m, asha), m.last()]).toEqual([0, at]);
    expect((await fetch(`${base}/api/log?after=0`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect((await send(boss, on(asha), KEY)).body["answer"]).toEqual([{ type: "Enabled", since: at }]);
    expect((await send(asha, buy(97, 1))).status).toBe(200);
  });
});
