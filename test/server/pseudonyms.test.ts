// The log does not say who somebody is (D91): in place of the name that a trader has taken there is a pseudonym in it. Who had his name before
// that keeps it, and no old log is changed. Here: where a name may not be, who may see it, and that a pseudonym stays with its owner.

import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMarketServer } from "../../src/server/http.js";
import { HOUSE, Market, UNUSED_NAME_MS } from "../../src/server/market.js";
import { Membership, type Ask } from "../../src/server/membership.js";
import { KEY_NAME, Names, newKey } from "../../src/server/names.js";
import { looksLikePseudonym, START, type LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { stateHash } from "../../src/replay/replay.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import type { ParticipantId, SequencedEvent } from "../../src/domain/types.js";
import { AN_HOUR, buy, DIR, inLog, join, ManualClock, openMarket, sell } from "../support/server.js";
import { readText } from "../support/text.js";

const ASHA = "Asha" as ParticipantId;
const why = (a: { ok: boolean }) => ("why" in a ? a.why : "ok");
const errorOf = (a: { ok: boolean }) => ("error" in a ? a.error : "ok");
const LOG = `${DIR}/log.ndjson`;
/** The files of a market that have this text in them. */
const filesWith = (fs: MemoryFileSystem, text: string): string[] => fs.list(DIR).filter((name) => (fs.read(`${DIR}/${name}`) as string).includes(text));
/** A market that an older version has written: nine events of Asha and Ravi, a snapshot and the key. */
function older(): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  for (const name of ["log.ndjson", "names.key", "snap-000000000005.json"]) {
    fs.create(`${DIR}/${name}`);
    fs.append(`${DIR}/${name}`, readText(`test/fixtures/market-before-refs/${name}`));
  }
  return fs;
}
const OLD_ASHA = "QXNoYQ.lMDXIJjQ5GvlU9EBxfOTnwxWi4Nj3X7aXyEAq7h5m-U"; // her token, made by that version

describe("the name of a trader", () => {
  it("is in names.key and in no other file, whatever he and the operator do, and in nothing that others get", () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const m = openMarket(fs, clock);
    const [asha, ravi, boss] = ["Asha Verma", "Ravi", "Boss"].map((name) => join(m, name).who) as [ParticipantId, ParticipantId, ParticipantId];
    m.submit(asha, buy(99, 5, { ref: "a1" }));
    m.submit(ravi, sell(99, 2));
    m.submit(asha, { type: "Amend", orderId: 1, newTotalQty: 9 });
    m.revoke(asha);
    m.submit(boss, { type: "OperatorCancel", participant: asha }, true);
    m.submit(boss, { type: "ConfigSet", config: { maxOrderQty: 50, overrides: [{ participant: asha, maxOrderQty: 5 }] } }, true);
    m.submit(asha, { type: "CancelAll" });
    expect(m.last()).toBe(7);
    const sent = JSON.stringify([m.read(START), m.startState(), m.book(), m.answerTo(5)]);
    m.close(); // writes a snapshot
    for (const name of ["Asha", "Verma", "Ravi", "Boss", Buffer.from("Asha Verma").toString("base64url")]) {
      expect(filesWith(fs, name), name).toEqual(["Asha", "Verma", "Ravi"].includes(name) ? [KEY_NAME] : []); // Boss has only sent what an operator sends
      expect(sent, name).not.toContain(name);
    }
    expect(filesWith(fs, asha)).toEqual(["log.ndjson", KEY_NAME, "snap-000000000007.json"]);
  });

  it("belongs to a pseudonym that says nothing about it, stays the same after a crash, and replays to the same state", () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const m = openMarket(fs, clock);
    const { who, token } = join(m, "Asha");
    expect(who).toMatch(/^T-[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(m.pseudonyms()).toEqual([{ participant: who, name: "Asha" }]);
    m.submit(who, buy(90, 1));
    fs.crash();
    const again = openMarket(fs, clock);
    expect([again.who(token), again.pseudonyms(), why(again.join("asha", undefined))]).toEqual([who, [{ participant: who, name: "Asha" }], "taken"]);
    const copy = new Replica();
    expect(copy.absorb(again.read(START) as LogReply).ok).toBe(true);
    expect(stateHash(copy.current())).toBe(stateHash(m.stateNow()));
  });

  it("gets a new pseudonym when somebody else takes it, because nobody has used it: the two have nothing to do with each other", () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const m = openMarket(fs, clock);
    const first = join(m, "Asha");
    clock.ms += UNUSED_NAME_MS;
    const second = join(m, "Asha");
    expect(second.who).not.toBe(first.who);
    expect([m.who(first.token), m.who(second.token), m.pseudonyms()]).toEqual([undefined, second.who, [{ participant: second.who, name: "Asha" }]]);
    expect(why(m.revoke(first.who))).toBe("bad request"); // nobody has this pseudonym any more
  });

  it("can't look like a pseudonym, and a pseudonym is drawn again if somebody has it", () => {
    const m = openMarket();
    for (const name of ["T-7K2M9QX4", "t-7k2m9qx4", "T-ABCDEFGH"]) expect(m.join(name, undefined)).toEqual({ ok: false, why: "bad request", error: "a name can't look like the pseudonyms that this server gives" });
    for (const name of ["T-7K2M9QX", "T-7K2M9QX44", "T7K2M9QX4", "T-7K2M QX4"]) expect(why(m.join(name, undefined)), name).toBe("ok");
    const drawn: number[] = [];
    const numbers = [5, 1, 5, 5, 6, 2]; // Asha gets 5; Ravi draws it twice more and then gets 6
    const names = new Names("key", { random: (below) => (drawn.push(below), numbers.shift() as number) });
    names.claim(ASHA);
    names.claim("Ravi" as ParticipantId);
    expect([names.inLog("Asha"), names.inLog("Ravi")]).toEqual(["T-50000000", "T-60000000"]);
    expect(drawn).toEqual([32 ** 8, 2 ** 48 - 1, 32 ** 8, 32 ** 8, 32 ** 8, 2 ** 48 - 1]);
  });

  it("that a restart has given to somebody else is not his any more: the two would have the same orders", () => {
    const now = () => 1_000_000;
    const before = new Names("key", { now, random: () => 5 });
    const token = before.token(ASHA);
    const after = new Names("key", { now, random: () => 5 }); // it knows nothing about Asha, who has never sent a command
    after.claim("Ravi" as ParticipantId);
    expect([before.inLog("Asha"), after.inLog("Ravi")]).toEqual(["T-50000000", "T-50000000"]);
    expect([before.owner(token), after.owner(token), new Names("key", { now }).owner(token)]).toEqual(["T-50000000", undefined, "T-50000000"]);
  });

  it("many draws are all different, and use all letters in every place", () => {
    const m = openMarket();
    const all = Array.from({ length: 900 }, (_, i) => join(m, `Trader ${i}`).who);
    expect(new Set(all).size).toBe(900);
    expect(all.every(looksLikePseudonym)).toBe(true);
    for (let place = 2; place < 10; place++) expect(new Set(all.map((who) => who[place])).size, `place ${place}`).toBe(32);
  });

  it("never gets into the log by a mistake of the operator, nor by one of this program", () => {
    const m = openMarket();
    const asha = join(m, "Asha").who;
    const boss = join(m, "Boss").who;
    m.submit(asha, buy(90, 1));
    const last = m.last();
    const operator = (body: object) => m.submit(boss, body, true);
    const limit = (...participants: string[]) => operator({ type: "ConfigSet", config: { overrides: participants.map((participant) => ({ participant, maxOrderQty: 5 })) } });
    const hint = { ok: false, why: "bad request", error: `Asha is ${asha} in the log: send that` };
    expect([operator({ type: "OperatorCancel", participant: "Asha" }), limit("Asha"), limit(asha, "Asha")]).toEqual([hint, hint, hint]);
    expect([errorOf(limit("Zoya")), errorOf(limit(asha.toLowerCase())), errorOf(limit("house MAKER"))]).toEqual(["nobody has the name Zoya", `nobody has the name ${asha.toLowerCase()}, but there is ${asha}`, "nobody has the name house MAKER, but there is House maker"]);
    expect(() => m.submit(ASHA, buy(90, 1))).toThrow("a name in place of the pseudonym");
    expect(m.last()).toBe(last);
    expect([why(limit(asha, HOUSE.maker)), why(m.submit(asha, buy(90, 1)))]).toEqual(["ok", "ok"]); // and nothing is broken
  });

  it("that has a limit in the log from before D91 can stand there again, as long as nobody has taken it", () => {
    const m = Market.open({ fs: new MemoryFileSystem(), dir: DIR, clock: new ManualClock(), makeKey: () => "key", inCluster: true });
    const config = (...names: string[]) => ({ type: "ConfigSet", config: { overrides: names.map((participant) => ({ participant, maxOrderQty: 5 })) } });
    m.apply({ seq: 1, ts: 1, command: config("Zoya", "Meena") } as unknown as SequencedEvent);
    expect([why(m.prepare(HOUSE.maker, config("Zoya", "Meena"), true)), why(m.prepare(HOUSE.maker, config("Zoya", "Uma"), true))]).toEqual(["ok", "bad request"]);
    const zoya = join(m, "Zoya").who; // the limit was not for her pseudonym, and the operator has to know that
    expect(errorOf(m.prepare(HOUSE.maker, config("Zoya", "Meena"), true))).toBe(`Zoya is ${zoya} in the log: send that`);
    expect(why(m.prepare(HOUSE.maker, config(zoya, "Meena"), true))).toBe("ok");
  });
});

describe("a market of an older version", () => {
  it("keeps every byte of its log; its traders go on under their names, and only who comes now gets a pseudonym", () => {
    const fs = older();
    const old = fs.read(LOG) as string;
    const m = openMarket(fs);
    expect(stateHash(m.recovered().state)).toBe("60da87043cba469c7c7954a61b20a4e053ef52d95b6a50d267369e139c198987"); // printed by that version
    expect([m.who(OLD_ASHA), m.pseudonyms()]).toEqual(["Asha", []]);
    const renewed = m.join("Asha", OLD_ASHA);
    expect(renewed).toEqual({ ok: true, value: { participant: "Asha", name: "Asha", token: expect.any(String) } });
    const token = renewed.ok ? renewed.value.token : "";
    const uma = join(m, "Uma").who;
    expect([m.submit(ASHA, buy(80, 1)), m.submit(uma, buy(81, 1))].map(why)).toEqual(["ok", "ok"]);
    const now = fs.read(LOG) as string;
    expect(now.startsWith(old)).toBe(true);
    expect(now.slice(old.length).split("\n").slice(0, -1).map((l) => (JSON.parse(l) as { command: { participant: string } }).command.participant)).toEqual(["Asha", uma]);
    // Both are who they were after a restart.
    const again = openMarket(fs);
    expect([again.who(token), again.pseudonyms()]).toEqual(["Asha", [{ participant: uma, name: "Uma" }]]);
    expect(again.submit(uma, { type: "OperatorCancel", participant: "Asha" }, true)).toMatchObject({ ok: true }); // her name is right: it is in the log
  });

  it("gives a pseudonym to whoever has taken his name there and never sent a command: his old token is good for nothing, and the name is free for him", () => {
    const fs = older();
    const clock = new ManualClock();
    // What the version before this one gave out. It has written nothing down for Uma.
    const old = new Names("the key of a test market, not a secret", { now: () => clock.ms });
    old.accept('{"name":"Uma","claim":77}');
    const token = old.token("Uma" as ParticipantId);
    expect(token.split(".")).toHaveLength(4);
    const m = openMarket(fs, clock);
    expect([m.who(token), m.isBack("Uma", token)]).toEqual([undefined, false]);
    const r = m.join("Uma", token);
    expect(r).toMatchObject({ ok: true, value: { name: "Uma", participant: expect.stringMatching(/^T-/) } });
    expect(filesWith(fs, "Uma")).toEqual([]);
  });

  it("and a claim that is in names.key already stays as it is, without a pseudonym: the name can be in the log at any moment", () => {
    const [fs, clock] = [older(), new ManualClock()];
    fs.append(`${DIR}/${KEY_NAME}`, '\n{"name":"Uma","claim":77}');
    const old = new Names("the key of a test market, not a secret", { now: () => clock.ms });
    old.accept('{"name":"Uma","claim":77}');
    const m = openMarket(fs, clock);
    expect([m.who(old.token("Uma" as ParticipantId)), m.pseudonyms()]).toEqual(["Uma", []]);
  });
});

describe("the file with the names", () => {
  it("keeps the pseudonyms when there is a new key: all tokens are worthless, and the operator still knows whose orders they are", () => {
    const fs = new MemoryFileSystem();
    const before = openMarket(fs);
    const { who, token } = join(before, "Asha");
    before.submit(who, buy(90, 1));
    fs.append(`${DIR}/${KEY_NAME}`, '\n{"name":"Old","claim":3}\n{"na'); // a trader without a pseudonym, whom the log knows, and a line that was cut short
    expect(newKey(fs, DIR, () => "second key")).toBe("second key");
    expect((fs.read(`${DIR}/${KEY_NAME}`) as string).split("\n").map((l) => l.replace(/\d{6,}/, "n"))).toEqual(["second key", `{"name":"Asha","claim":n,"pseudonym":"${who}"}`]);
    const m = openMarket(fs);
    expect([m.who(token), m.pseudonyms(), why(m.join("Asha", undefined))]).toEqual([undefined, [{ participant: who, name: "Asha" }], "taken"]);
    const given = m.revoke(ASHA); // the operator gives her a new one
    expect(given.ok && [given.value.participant, given.value.name, m.who(given.value.token)]).toEqual([who, "Asha", who]);
  });

  it("if it is lost the market opens all the same; then nobody knows the names, and the operator can give out a pseudonym's token", () => {
    const fs = new MemoryFileSystem();
    const before = openMarket(fs);
    const { who } = join(before, "Asha");
    before.submit(who, buy(90, 1));
    fs.remove(`${DIR}/${KEY_NAME}`);
    const m = openMarket(fs, undefined, "another key");
    expect([m.pseudonyms(), inLog(m, "Asha"), why(m.join(who, undefined))]).toEqual([[], "Asha", "bad request"]);
    const stranger = join(m, "Asha").who; // the name is free, but nothing of the first one comes with it
    expect(stranger).not.toBe(who);
    expect(m.submit(stranger, { type: "Cancel", orderId: 1 })).toMatchObject({ ok: false, why: "not allowed" });
    const given = m.revoke(who);
    expect(given.ok && m.who(given.value.token)).toBe(who);
    expect(m.submit(who, { type: "Cancel", orderId: 1 }).ok).toBe(true);
  });
});

describe("a page whose pseudonym has changed", () => {
  it("does not go on as if nothing had happened: it signs in again, and has its name then", async () => {
    const clock = new ManualClock();
    let market: Market = openMarket(undefined, clock);
    const stored = new Map<string, string>();
    const ask: Ask = async (_path, body) => {
      const { name, token } = body as { name: string; token?: string };
      const r = market.join(name, token);
      return r.ok ? r.value : { why: r.why, error: r.error };
    };
    const o = { ask, store: { read: (name: string) => stored.get(name), write: (name: string, token: string) => void stored.set(name, token) }, now: () => clock.ms, sleep: async () => {} };
    const page = await Membership.join("Asha", o);
    if (!page.ok) throw new Error(page.error);
    market = openMarket(undefined, clock, "another key"); // the server has begun a new market, and she never sent a command
    expect(await page.value.renew(page.value.current())).toBe(false);
    const again = await Membership.join("Asha", o); // the name is not taken: this browser has its token
    expect(again.ok && [again.value.participant === page.value.participant, market.who(again.value.current())]).toEqual([false, again.ok && again.value.participant]);
  });
});

// ---------- over HTTP ----------

const KEY = "the-operators-key-0123456789abcdef";
let stop: (() => void) | undefined;
afterEach(() => stop?.());

describe("whose pseudonym is whose", () => {
  it("is told to the operator, and to nobody else: not to the trader himself, not with a wrong key, and not when the log is open to everybody", async () => {
    for (const openLog of [false, true]) {
      const market = openMarket();
      const asha = join(market, "Asha");
      const ravi = join(market, "Ravi");
      const server = createMarketServer({ market, page: "<!doctype html>", operatorKey: KEY, onError: (e) => { throw e; }, waitMs: AN_HOUR, openLog });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      stop = () => (server.close(), server.closeAllConnections());
      const get = async (path: string, headers: Record<string, string> = {}) => {
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers });
        return { status: res.status, body: (await res.json()) as unknown };
      };
      const refused = { status: 403, body: { why: "not allowed", error: "only the operator of this server can see the names" } };
      const token = { authorization: `Bearer ${asha.token}` };
      const wrong: Record<string, string>[] = [{}, token, { ...token, "x-operator": "" }, { ...token, "x-operator": KEY.slice(1) }, { "x-operator": `${KEY}x` }];
      for (const headers of wrong) expect(await get("/api/names", headers), JSON.stringify(headers)).toEqual(refused);
      expect(await get("/api/names", { "x-operator": KEY })).toEqual({ status: 200, body: { traders: [{ participant: asha.who, name: "Asha" }, { participant: ravi.who, name: "Ravi" }] } });
      expect((await get("/api/names?name=Asha", { "x-operator": KEY })).status).toBe(400);
      for (const path of ["/api/log", "/api/state", "/api/status"]) expect(JSON.stringify((await get(path, token)).body), path).not.toMatch(/Asha|Ravi/);
      stop();
    }
  });
});
