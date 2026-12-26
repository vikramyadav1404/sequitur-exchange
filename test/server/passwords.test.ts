// Passwords and accounts (D95): what is kept of a password, who gets in with one, who does not, and what somebody can find out by trying.

import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { scryptSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParticipantId } from "../../src/domain/types.js";
import { createMarketServer, LIMITS, type HttpOptions } from "../../src/server/http.js";
import { HOUSE, type Market } from "../../src/server/market.js";
import { KEY_NAME, newKey } from "../../src/server/names.js";
import { isRecord, LEAST_CHARACTERS, matches, MOST_CHARACTERS, problemWith, recordOf } from "../../src/server/passwords.js";
import type { JoinReply, Problem } from "../../src/server/protocol.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { buy, DIR, join, ManualClock, openMarket } from "../support/server.js";
import { three, type Machine } from "../support/machines.js";

const GOOD = "seven green boats at dawn";
const OTHER = "a kettle under the stairs";
const KEY = "o".repeat(32);

/**
 * What the server does with a password is the real work. But a test can see when it begins, and hold it until the test lets go: so "while it was checked" lasts as long as
 * the test needs, on every computer. "check": is this the password? "hash": make the record of a new one.
 */
const work = vi.hoisted(() => ({ begun: [] as ("check" | "hash")[], gate: Promise.resolve() as Promise<void> }));
vi.mock("../../src/server/passwords.js", async (original) => {
  const real = await original<typeof import("../../src/server/passwords.js")>();
  const seen = <A extends unknown[], T>(what: "check" | "hash", does: (...a: A) => Promise<T>) => async (...a: A): Promise<T> => {
    const { gate } = work;
    work.begun.push(what);
    const result = await does(...a);
    await gate;
    return result;
  };
  return { ...real, matches: seen("check", real.matches), recordOf: seen("hash", real.recordOf) };
});
/** Hold everything that begins from now on. Returns what lets go of it. */
function hold(): () => void {
  let open = () => {};
  const gate = new Promise<void>((done) => (open = done));
  [work.gate, work.begun.length] = [gate, 0];
  const letGo = () => {
    if (work.gate === gate) work.gate = Promise.resolve();
    open();
  };
  held.push(letGo);
  return letGo;
}
const held: (() => void)[] = [];
afterEach(() => held.splice(0).forEach((letGo) => letGo())); // a test that fails does not hold up the others
const begun = (...what: ("check" | "hash")[]) => expect.poll(() => work.begun).toEqual(what);

describe("a password", () => {
  it("is kept as a salted scrypt hash with its setting, and never twice the same; only the right one matches", async () => {
    const [one, two] = [await recordOf(GOOD), await recordOf(GOOD)];
    expect(one).toMatch(/^\$scrypt\$ln=15,r=8,p=3\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect([one === two, one.includes("boats"), isRecord(one)]).toEqual([false, false, true]);
    const [, , , salt, hash] = one.split("$") as [string, string, string, string, string];
    expect(scryptSync(GOOD, Buffer.from(salt, "base64"), 32, { N: 32_768, r: 8, p: 3, maxmem: 2 ** 27 }).toString("base64")).toBe(`${hash}=`); // so another program can read it
    expect([await matches(GOOD, one), await matches(GOOD, two), await matches(`${GOOD} `, one), await matches(GOOD.toUpperCase(), one), await matches("", one)]).toEqual([true, true, false, false, false]);
  });

  it("is the same however a letter is written; a record with another setting still works; and a damaged one, or none, is a no and no error", async () => {
    const record = await recordOf("caf\u00e9 at the old harbour");
    expect(await matches("cafe\u0301 at the old harbour", record)).toBe(true);
    const weaker = `$scrypt$ln=10,r=8,p=1$${Buffer.alloc(16, 7).toString("base64").replace(/=+$/, "")}$${scryptSync(GOOD, Buffer.alloc(16, 7), 32, { N: 1024, r: 8, p: 1 }).toString("base64").replace(/=+$/, "")}`;
    expect([await matches(GOOD, weaker), await matches(OTHER, weaker)]).toEqual([true, false]);
    for (const bad of [undefined, "", GOOD, record.slice(0, -1), record.replace("scrypt", "plain"), `${record}\n`]) expect([isRecord(bad), await matches(GOOD, bad)], String(bad)).toEqual([false, false]);
  });

  it("has 15 to 128 characters of any kind, and is not one that everybody would try first", () => {
    const at = (n: number): string => Array.from({ length: n }, (_, i) => String.fromCodePoint(0x1f600 + ((i * 7) % 60))).join("");
    expect([at(LEAST_CHARACTERS), at(MOST_CHARACTERS), GOOD, OTHER, "9 lives, 2 cats!", "   three spaces   ", "\u0928\u092e\u0938\u094d\u0924\u0947 \u0926\u0941\u0928\u093f\u092f\u093e \u0915\u0948\u0938\u0947"].map((p) => problemWith(p, "Asha"))).toEqual(Array(7).fill(undefined));
    expect(problemWith(at(LEAST_CHARACTERS - 1), "Asha")).toContain("at least 15 characters");
    expect(problemWith(at(MOST_CHARACTERS + 1), "Asha")).toContain("at most 128 characters");
    for (const p of [undefined, null, 123456789012345, ["a password in a list"]]) expect(problemWith(p, "Asha")).toBe("a password is a text");
    for (const p of ["aaaaaaaaaaaaaaaaaaaa", "123456789012345", "987654321098765", "abcdefghijklmnop", "qwertyuiopasdfgh", "passwordpassword", "password12345678", "Sequitur-Sequitur", "asha asha asha asha", "Asha.Password.2026", "abcabcabcabcabcabc", "1212 1212 1212 1212", "cloud cloud cloud", "abaabbabaababbab", "sequitur password kx7q2"]) {
      expect(problemWith(p, "Asha"), p).toContain("one of the first");
    }
    expect(problemWith("asha likes long evening walks", "Asha")).toBeUndefined(); // the name in it is fine if enough is left
  });
});

describe("a name with a password", () => {
  it("is taken for good at once, also after a restart and without a command in the log; a new password or a sign-out ends all tokens", async () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const market = openMarket(fs, clock);
    const record = await recordOf(GOOD);
    const r = market.register("Asha", record);
    if (!r.ok) throw new Error(r.error);
    expect(r.value).toEqual({ participant: expect.stringMatching(/^T-/), name: "Asha", token: expect.any(String), hasPassword: true });
    const taken = { ok: false, why: "taken", error: "the name asha has a password: sign in with it" };
    expect([market.join("asha", undefined), market.register("asha", record), market.join("asha", "x")]).toEqual([taken, taken, taken]);
    clock.ms += 1e9;
    fs.crash();
    const later = openMarket(fs, clock);
    expect([later.join("asha", undefined), later.passwordOf("ASHA"), later.signIn("aSHa" as ParticipantId)]).toMatchObject([taken, record, { name: "Asha", participant: r.value.participant, hasPassword: true }]);
    // Her own sign-out keeps the password, and another one ends the tokens in the same way.
    const asha = r.value.participant as ParticipantId;
    const tokens = [later.signIn("Asha" as ParticipantId).token];
    later.revoke(asha);
    expect([later.who(tokens[0]), later.passwordOf("Asha")]).toEqual([undefined, record]);
    tokens.push(later.signIn("Asha" as ParticipantId).token);
    const next = await recordOf(OTHER);
    const fresh = later.revoke(asha, next);
    expect([later.who(tokens[1]), later.passwordOf("Asha"), fresh.ok && later.who(fresh.value.token)]).toEqual([undefined, next, asha]);
    fs.crash();
    expect([openMarket(fs, clock).passwordOf("Asha"), openMarket(fs, clock).who(tokens[1])]).toEqual([next, undefined]);
  });

  it("the record is only in names.key, in one line with the claim: cut off by a power cut, the password before it is still there", async () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const market = openMarket(fs, clock);
    const [first, second] = [await recordOf(GOOD), await recordOf(OTHER)];
    const r = market.register("Asha", first);
    const { participant, token } = (r.ok ? r.value : {}) as JoinReply;
    market.submit(participant as ParticipantId, buy(90, 1));
    const file = `${DIR}/${KEY_NAME}`;
    const before = fs.read(file) as string;
    market.revoke(participant as ParticipantId, second);
    const added = (fs.read(file) as string).slice(before.length);
    expect(added).toMatch(/^\n\{"name":"Asha","claim":\d+,"pseudonym":"T-\w{8}","password":"\$scrypt\$[^"]+"\}$/);
    expect(fs.list(DIR).filter((name) => (fs.read(`${DIR}/${name}`) ?? "").includes("$scrypt$"))).toEqual([KEY_NAME]);
    for (const cut of [1, 20, added.length - 1]) {
      fs.create(file);
      fs.append(file, before + added.slice(0, cut));
      const again = openMarket(fs, clock);
      expect([again.passwordOf("Asha"), again.who(token)], `after ${cut} bytes`).toEqual([first, participant]);
    }
  });

  it("outlives a new key for the names, also for a trader who is in the log with his name (D91)", async () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const market = openMarket(fs, clock);
    market.submit("Old" as ParticipantId, buy(80, 1));
    const record = await recordOf(GOOD);
    const old = market.revoke("Old" as ParticipantId, record);
    market.register("Asha", record);
    newKey(fs, DIR, () => "another key");
    const later = openMarket(fs, clock);
    expect([later.passwordOf("Old"), later.passwordOf("Asha"), old.ok && later.who(old.value.token)]).toEqual([record, record, undefined]);
    expect(later.signIn("Old" as ParticipantId)).toMatchObject({ participant: "Old", name: "Old", hasPassword: true });
  });

  it("has its place also when all others are taken: after a long time in which nobody has used it, and after a restart", async () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const market = openMarket(fs, clock);
    market.register("Asha", await recordOf(GOOD));
    const fill = (m: Market): number => {
      let n = 0;
      while (m.join(`N${n}`, undefined).ok) n++;
      return n;
    };
    const free = fill(market);
    expect(free).toBeGreaterThan(900);
    for (const again of [market, openMarket(fs, clock)]) {
      clock.ms += 1e9; // now all the others can be forgotten
      expect(fill(again)).toBe(free);
      expect(again.who(again.signIn("Asha" as ParticipantId).token)).toBeDefined();
    }
  });

  it("whoever takes a name that somebody has given up gets nothing of its password", async () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const market = openMarket(fs, clock);
    const r = market.register("Asha", await recordOf(GOOD));
    market.revoke((r.ok ? r.value.participant : "") as ParticipantId, null); // the operator; and she never comes back
    const later = openMarket(fs, clock);
    expect(join(later, "Asha").who === (r.ok && r.value.participant)).toBe(false);
    expect([later.passwordOf("Asha"), openMarket(fs, clock).passwordOf("Asha")]).toEqual([undefined, undefined]);
  });
});

// ---------- over HTTP ----------

let stop: (() => void)[] = [];
afterEach(() => stop.splice(0).forEach((f) => f()));

type Answered = [number, Partial<JoinReply & Problem>];
async function serve(more: Partial<HttpOptions> = {}, market: Market = openMarket()) {
  const errors: unknown[] = [];
  const passwords: boolean[] = [];
  const server = createMarketServer({ market, page: "<!doctype html>", operatorKey: KEY, onError: (e) => errors.push(e), onPassword: (isRight) => passwords.push(isRight), ...more });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  stop.push(() => (server.close(), server.closeAllConnections()));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, token?: string, headers: Record<string, string> = {}): Promise<Answered> => {
    const res = await fetch(at + path, { method: "POST", headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers }, body: JSON.stringify(body) });
    return [res.status, (await res.json()) as Answered[1]];
  };
  const register = (name: string, password: string) => post("/api/register", { name, password });
  const login = (name: string, password: string, headers = {}) => post("/api/login", { name, password }, undefined, headers);
  const status = async () => ((await (await fetch(`${at}/api/status`)).json()) as { accounts: unknown }).accounts;
  return { market, at, post, register, login, status, errors, passwords };
}
const WRONG: Answered = [401, { why: "not signed in", error: "this name and this password do not belong together" }];

describe("accounts over HTTP", () => {
  it("somebody makes an account, comes back from another computer with his password, and is the same trader", async () => {
    const { market, register, login, post, passwords, errors } = await serve();
    const [code, asha] = await register("Asha", GOOD);
    expect([code, asha]).toEqual([200, { participant: market.pseudonyms()[0]?.participant, name: "Asha", token: expect.any(String), hasPassword: true }]);
    expect((await post("/api/orders", buy(90, 1), asha.token))[0]).toBe(200);
    const [again, there] = await login("asha", GOOD); // the name as he types it, and as it is
    expect([again, there.participant, there.name, market.who(there.token)]).toEqual([200, asha.participant, "Asha", asha.participant]);
    expect((await post("/api/orders", { type: "CancelAll" }, there.token))[1]).toMatchObject({ answer: [{ type: "Cancelled" }, { type: "AllCancelled", orders: 1 }] });
    expect([market.who(asha.token), passwords, errors]).toEqual([asha.participant, [true], []]); // the first computer is still signed in
  });

  it("a wrong password, a name that nobody has, one without a password, a pseudonym and a trader of the house all get the same answer", async () => {
    const { market, register, login, post } = await serve();
    const [, asha] = await register("Asha", GOOD);
    join(market, "Ravi");
    for (const [name, password] of [["Asha", OTHER], ["Asha", GOOD.toUpperCase()], ["Asha", ""], ["Nobody", GOOD], ["Ravi", GOOD], ["Ravi", ""], [asha.participant as string, GOOD], [HOUSE.maker, GOOD], ["legacy", GOOD]] as const) {
      expect(await login(name, password), `${name}/${password}`).toEqual(WRONG);
    }
    for (const body of [{}, { name: "Asha" }, { password: GOOD }, { name: "Asha", password: 7 }, { name: ["Asha"], password: GOOD }, { name: "x".repeat(65), password: GOOD }, [], "Asha", null]) {
      expect((await post("/api/login", body))[0], JSON.stringify(body)).toBe(400);
    }
  });

  it("nobody can register a name that somebody has, a pseudonym, or one of the house; a password that is easy to guess is refused, and then nothing is taken", async () => {
    const { market, register, login } = await serve();
    const ravi = join(market, "Ravi");
    expect(await register("ravi", GOOD)).toEqual([409, { why: "taken", error: "somebody else has the name ravi on this server" }]);
    expect((await register(HOUSE.maker, GOOD))[0]).toBe(409);
    expect((await register("T-ABCDEFGH", GOOD))[0]).toBe(400);
    expect(await register("Asha", "too short")).toEqual([400, { why: "bad request", error: expect.stringContaining("at least 15 characters") }]);
    expect(await register("Asha", "asha asha asha asha")).toEqual([400, { why: "bad request", error: expect.stringContaining("one of the first") }]);
    expect([market.pseudonyms().map((p) => p.name), market.who(ravi.token)]).toEqual([["Ravi"], ravi.who]);
    // Two people want the same name at the same moment: one gets it, and only his password is good.
    const both = await Promise.all([register("Asha", GOOD), register("Asha", OTHER)]);
    expect(both.map(([code]) => code).sort()).toEqual([200, 409]);
    const his = both[0]?.[0] === 200 ? GOOD : OTHER;
    expect([(await login("Asha", his))[0], (await login("Asha", his === GOOD ? OTHER : GOOD))[0]]).toEqual([200, 401]);
  });

  it("only the trader himself sets his password. A stolen token is not enough to change it, and a change signs out everybody else", async () => {
    const { market, post, login } = await serve();
    const [asha, ravi] = [join(market, "Asha"), join(market, "Ravi")];
    market.setCancelAfter(asha.who, 60);
    const set = (body: object, token?: string) => post("/api/password", body, token);
    expect([(await set({ newPassword: GOOD }))[0], (await set({ newPassword: "x" }, asha.token))[0]]).toEqual([401, 400]);
    const [code, first] = await set({ newPassword: GOOD }, asha.token); // she had only a name until now
    expect([code, first.participant, first.hasPassword, market.who(asha.token), market.who(first.token)]).toEqual([200, asha.who, true, undefined, asha.who]);
    // Ravi can't do it for her, whatever he sends.
    expect((await set({ name: "Asha", participant: asha.who, password: GOOD, newPassword: OTHER }, ravi.token))[1]).toMatchObject({ name: "Ravi" });
    expect((await login("Asha", GOOD))[0]).toBe(200);
    // Whoever has only the token.
    expect(await set({ newPassword: OTHER }, first.token)).toEqual([400, { why: "bad request", error: "send the password that you have now, too" }]);
    expect(await set({ password: OTHER, newPassword: OTHER }, first.token)).toEqual([403, { why: "not allowed", error: "this is not the password that you have now" }]);
    expect(market.who(first.token)).toBe(asha.who);
    const [done, second] = await set({ password: GOOD, newPassword: OTHER }, first.token);
    expect([done, market.who(first.token), market.who(second.token)]).toEqual([200, undefined, asha.who]);
    expect([(await login("Asha", GOOD))[0], (await login("Asha", OTHER))[0], market.cancelAfter(asha.who)]).toEqual([401, 200, { cancelAfter: 60 }]);
  });

  it("the operator takes back the tokens of somebody, and the password with them; the trader comes in again only with the token that the operator hands him", async () => {
    const { market, register, login, post } = await serve();
    const [, asha] = await register("Asha", GOOD);
    const [, boss] = await register("Boss", OTHER);
    const op = { "x-operator": KEY };
    expect((await post("/api/revoke", { name: "Asha" }, boss.token))[0]).toBe(403);
    const [code, given] = await post("/api/revoke", { name: "Asha" }, boss.token, op);
    expect([code, given.hasPassword, market.who(asha.token), (await login("Asha", GOOD))[0]]).toEqual([200, undefined, undefined, 401]);
    expect((await register("Asha", GOOD))[0]).toBe(409); // and the name is still hers
    const [, back] = await post("/api/password", { newPassword: GOOD }, given.token);
    expect([back.participant, (await login("Asha", GOOD))[0]]).toEqual([asha.participant, 200]);
    // If he does it for himself, or a trader does, the password stays.
    for (const [body, token, headers, who, password] of [[{ name: "Boss" }, boss.token, op, "Boss", OTHER], [{}, back.token, {}, "Asha", GOOD]] as const) {
      expect((await post("/api/revoke", body, token, headers))[1].hasPassword).toBe(true);
      expect((await login(who, password))[0]).toBe(200);
    }
  });

  it("the server says who gets a new name, and keeps to it; whoever has one can always come back", async () => {
    const market = openMarket();
    const ravi = join(market, "Ravi");
    const op = { "x-operator": KEY };
    const NOT = { why: "not allowed", error: expect.stringContaining("ask the operator") };
    const byPassword = await serve({ newNames: "password" }, market);
    expect(await byPassword.status()).toEqual({ newNames: "password", passwords: true });
    expect(await byPassword.post("/api/join", { name: "Mei" })).toEqual([403, NOT]);
    expect((await byPassword.post("/api/join", { name: "Ravi", token: ravi.token }))[1].participant).toBe(ravi.who);
    expect((await byPassword.register("Mei", GOOD))[0]).toBe(200);
    expect((await byPassword.post("/api/join", { name: "Tom" }, undefined, op))[0]).toBe(200);

    const byOperator = await serve({ newNames: "operator" }, market);
    expect(await byOperator.post("/api/join", { name: "Uma" })).toEqual([403, NOT]);
    expect(await byOperator.register("Uma", GOOD)).toEqual([403, { why: "not allowed", error: "only the operator gives out new names on this server" }]);
    expect((await byOperator.post("/api/register", { name: "Zed", password: GOOD }, undefined, op))[0]).toBe(200);
    expect((await byOperator.login("Mei", GOOD))[0]).toBe(200);
    const [, uma] = await byOperator.post("/api/join", { name: "Uma" }, undefined, op); // he hands her this token
    expect((await byOperator.post("/api/password", { newPassword: OTHER }, uma.token))[0]).toBe(200);
    expect((await byOperator.login("Uma", OTHER))[1].participant).toBe(uma.participant);
    expect((await byOperator.post("/api/join", { name: "Zoe" }, undefined, { "x-operator": KEY.replace("o", "x") }))[0]).toBe(403);
  });

  it("a password is only taken over https or from this computer", async () => {
    // Behind a proxy that speaks TLS everybody may send one. Without it a request from another computer is refused; the tests of the real program try that.
    const { post, status } = await serve({ behindProxy: true });
    const far = { "x-forwarded-for": "198.51.100.7" };
    expect([await status(), (await post("/api/register", { name: "Asha", password: GOOD }, undefined, far))[0]]).toEqual([{ newNames: "open", passwords: true }, 200]);
  });
});

describe("somebody who tries passwords", () => {
  it("has ten wrong ones for a name at once and then one a minute, from wherever he comes; whoever is signed in does not notice", async () => {
    const now = { ms: 0 };
    const refused: string[] = [];
    const { register, login, post, market } = await serve({ behindProxy: true, now: () => now.ms, onLimit: (what) => refused.push(what), limits: { hashing: { atOnce: 2, inLine: 100 } } });
    const [, asha] = await register("Asha", GOOD);
    await register("Ravi", GOOD);
    const from = (i: number) => ({ "x-forwarded-for": `198.51.100.${i}` });
    const codes = await Promise.all(Array.from({ length: 14 }, (_, i) => login("Asha", `${OTHER} ${i}`, from(i)).then(([code]) => code)));
    expect([codes.filter((c) => c === 401).length, codes.filter((c) => c === 429).length]).toEqual([10, 4]);
    expect((await login("Asha", GOOD, from(99)))[1]).toEqual({ why: "too fast", error: "too many wrong passwords for this name; try again in a few minutes" }); // not even with the right one
    expect((await post("/api/orders", buy(90, 1), asha.token))[0]).toBe(200);
    expect((await post("/api/join", { name: "Asha", token: asha.token }))[0]).toBe(200);
    expect((await login("Ravi", GOOD, from(99)))[0]).toBe(200); // it is about this name only
    now.ms += 61_000;
    expect([(await login("Asha", GOOD, from(98)))[0], (await login("Asha", GOOD, from(98)))[0]]).toEqual([200, 200]); // right ones do not count
    expect([(await login("Asha", OTHER, from(97)))[0], (await login("Asha", OTHER, from(97)))[0]]).toEqual([401, 429]);
    expect(new Set(refused)).toEqual(new Set(["too many wrong passwords for this name; try again in a few minutes"]));
    expect(market.who(asha.token)).toBe(asha.participant);
  });

  it("from one address gets thirty tries at once, whatever the names are; a change of the password counts, too", async () => {
    const { login, post, market } = await serve({ now: () => 0, limits: { signIns: { burst: 3, perSecond: 1 } } });
    const { token } = join(market, "Asha");
    expect((await post("/api/password", { newPassword: GOOD }, token))[0]).toBe(200);
    expect([(await login("A1", OTHER))[0], (await login("A2", OTHER))[0], (await login("A3", OTHER))[0]]).toEqual([401, 401, 429]);
    const again = market.signIn("Asha" as ParticipantId).token;
    expect((await post("/api/password", { password: GOOD, newPassword: OTHER }, again))[0]).toBe(429);
    expect([LIMITS.signIns, LIMITS.guesses, LIMITS.hashing]).toEqual([{ burst: 30, perSecond: 0.5 }, { burst: 10, perSecond: 1 / 60 }, { atOnce: 1, inLine: 16 }]);
  });

  it("can't take all names in a moment: a new account counts like a new name, and only the operator has no limit", async () => {
    const { register, post } = await serve({ now: () => 0, limits: { joins: { burst: 2, perSecond: 1 } } });
    expect([(await register("A1", GOOD))[0], (await post("/api/join", { name: "A2" }))[0], (await register("A3", GOOD))[0]]).toEqual([200, 200, 429]);
    expect((await post("/api/register", { name: "A3", password: GOOD }, undefined, { "x-operator": KEY }))[0]).toBe(200);
  });

  it("can't keep the server busy: one password is hashed after the other, the line is short, and orders do not wait for it", async () => {
    const { market, login, register, post, passwords } = await serve({ limits: { hashing: { atOnce: 1, inLine: 2 } } });
    const [, asha] = await register("Asha", GOOD);
    // Of eight one is hashed and two are in line. The others hear at once that it is full: the one in front of them is not done until this test says so.
    let letGo = hold();
    const codes: number[] = [];
    const tries = Array.from({ length: 8 }, () => login("Asha", GOOD).then(([code]) => codes.push(code)));
    await expect.poll(() => codes).toEqual(Array(5).fill(503));
    expect((await post("/api/orders", buy(90, 1), asha.token))[0]).toBe(200);
    expect([work.begun, passwords, codes.length]).toEqual([["check"], [], 5]); // the order was faster than the first of them
    letGo();
    await Promise.all(tries);
    expect(codes).toEqual([...Array(5).fill(503), 200, 200, 200]);
    // Whoever finds the line full has not used up one of his tries.
    const asked = vi.spyOn(market, "passwordOf");
    letGo = hold();
    const others = Array.from({ length: 3 }, () => login("Nobody", GOOD));
    await expect.poll(() => asked.mock.calls).toEqual(Array(3).fill(["Nobody"])); // the server looks for the password when it has the request, and then it goes into the line
    for (let i = 0; i < 12; i++) expect((await login("Asha", GOOD))[0]).toBe(503);
    letGo();
    await Promise.all(others);
    expect((await login("Asha", GOOD))[0]).toBe(200);
  });

  it("is hashed beside the server, and not in its way", async () => {
    // Node does it in another thread. Without that the server could do nothing else until it is done: then these would be over without one turn of the event loop.
    const record = await recordOf(GOOD);
    for (const hashing of [() => matches(GOOD, record), () => recordOf(GOOD)]) {
      let others = 0;
      const other = setImmediate(function again() {
        others++;
        setImmediate(again).unref();
      });
      await hashing();
      clearImmediate(other);
      expect(others).toBeGreaterThan(0);
    }
  });

  it("learns nothing from the time that it takes: a name that nobody has is hashed like one with a password", async () => {
    const { register, login } = await serve();
    await register("Asha", GOOD);
    const time = async (name: string, i: number) => {
      const t = performance.now();
      expect(await login(name, `${OTHER} ${i}`)).toEqual(WRONG);
      return performance.now() - t;
    };
    // What else the computer has to do changes from one moment to the next. So two that follow each other are compared, and one pair that was disturbed does not decide.
    const ratios: number[] = [];
    for (let i = 0; i < 9; i++) {
      const [has, none] = i % 2 === 0 ? [await time("Asha", i), await time("Nobody", i)] : [await time("Nobody", i), await time("Asha", i)].reverse() as [number, number];
      ratios.push(none / has);
    }
    const middle = ratios.sort((a, b) => a - b)[4] as number;
    expect(middle, `${ratios}`).toBeGreaterThan(0.5);
    expect(middle, `${ratios}`).toBeLessThan(2);
  });

  it("does not get in with a password that was changed, or taken back, while it was checked", async () => {
    const market = openMarket();
    const { register, login, post } = await serve({}, market);
    const [, asha] = await register("Asha", GOOD);
    let letGo = hold();
    const slow = login("Asha", GOOD);
    await begun("check");
    // The other request is behind it, in the line. The server asks for her password only when it has the request and has taken her token, and from there it goes into the
    // line without a pause. If it were not there yet, the answer would be 401, and nothing would have been tried.
    const asked = vi.spyOn(market, "passwordOf");
    const change = post("/api/password", { password: GOOD, newPassword: OTHER }, asha.token);
    await expect.poll(() => asked.mock.calls.length).toBeGreaterThan(0);
    market.revoke(asha.participant as ParticipantId, null);
    expect(work.begun).toEqual(["check"]);
    letGo();
    expect([await slow, (await change)[0]]).toEqual([WRONG, 403]);
    expect([work.begun, market.passwordOf("Asha")]).toEqual([["check", "check"], undefined]);
    // The same if his token was taken back while the first password for the name was hashed (B48).
    const ravi = join(market, "Ravi");
    letGo = hold();
    const first = post("/api/password", { newPassword: GOOD }, ravi.token);
    await begun("hash");
    market.revoke(ravi.who);
    letGo();
    expect([(await first)[0], market.passwordOf("Ravi")]).toEqual([401, undefined]);
  });

  it("does not set a password with a token that was taken back, at whatever moment that was", async () => {
    // The operator takes the password as well; her own "sign out elsewhere" leaves it.
    for (const [how, answers] of [["with the password", { before: 401, check: 403, hash: 401, after: 200 }], ["only the tokens", { before: 401, check: 401, hash: 401, after: 200 }]] as const) {
      for (const [when, code] of Object.entries(answers)) {
        const { market, register, post } = await serve();
        const [, asha] = await register("Asha", GOOD);
        const old = market.passwordOf("Asha");
        const putOut = () => market.revoke(asha.participant as ParticipantId, how === "with the password" ? null : undefined);
        if (when === "before") putOut();
        const check = hold();
        const change = post("/api/password", { password: GOOD, newPassword: OTHER }, asha.token);
        let hash = () => {};
        if (when !== "before") {
          await begun("check"); // the old password is being checked
          if (when === "check") putOut();
          hash = hold();
          check();
          if (how === "only the tokens" || when !== "check") await begun("hash"); // the old one was right, and the new one is being hashed
          if (when === "hash") putOut();
        }
        check();
        hash();
        const [status, fresh] = await change;
        const next = market.passwordOf("Asha");
        if (when === "after") putOut();
        expect([status, market.who(asha.token), market.who(fresh.token)], `${how}, ${when}`).toEqual([code, undefined, undefined]);
        expect(next === old, `${how}, ${when}`).toBe(how === "only the tokens" && when !== "after"); // another one only if he was still in when it was done
        expect(market.passwordOf("Asha"), `${how}, ${when}`).toBe(how === "with the password" ? undefined : next);
      }
    }
  });
});

describe("on three machines", () => {
  const market = (m: Machine): Market => m.ledger.market;

  it("an account counts when two disks have it, every machine knows the password, and the next leader does, too", async () => {
    const [one, two, last] = three();
    const [record, other] = [await recordOf(GOOD), await recordOf(OTHER)];
    const heard: unknown[] = [];
    one.desk.register("Asha", record, (a) => heard.push(a));
    one.desk.register("asha", other, (a) => heard.push(a)); // the name is hers from the first moment
    expect(heard).toEqual([{ ok: false, why: "taken", error: "somebody else has the name asha on this server" }]);
    for (const m of [two, last]) m.follow(one);
    const reply = (heard[1] as { value: JoinReply }).value;
    expect(reply).toMatchObject({ name: "Asha", hasPassword: true });
    for (const m of [one, two, last]) expect([market(m).passwordOf("Asha"), market(m).who(reply.token)], `machine ${m.nr}`).toEqual([record, reply.participant]);
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    let changed: unknown;
    two.desk.revoke(reply.participant as ParticipantId, (a) => (changed = a), other);
    last.follow(two);
    expect([changed, market(last).passwordOf("Asha"), market(last).who(reply.token)]).toEqual([{ ok: true, value: expect.objectContaining({ hasPassword: true }) }, other, undefined]);
  });

  it("while a new claim is on its way there is no second one: whoever is being put out can't come back with it", () => {
    const [one, two, last] = three();
    one.desk.submit("Asha" as ParticipantId, buy(90, 1), false, () => {});
    for (const m of [two, last]) m.follow(one);
    const thief = market(one).tokenFor("Asha" as ParticipantId).token;
    const heard: { ok: boolean; why?: string }[] = [];
    one.desk.revoke("Asha" as ParticipantId, (a) => heard.push(a), null); // the operator
    expect(market(one).who(thief)).toBe("Asha"); // it is not confirmed yet
    one.desk.revoke("Asha" as ParticipantId, (a) => heard.push(a)); // the thief, who still has a good token
    expect(heard).toMatchObject([{ ok: false, why: "too fast" }]);
    for (const m of [two, last]) m.follow(one);
    expect([heard[1]?.ok, market(one).who(thief), market(two).who(thief)]).toEqual([true, undefined, undefined]);
    one.desk.revoke("Asha" as ParticipantId, (a) => heard.push(a)); // and later there can be another one
    for (const m of [two, last]) m.follow(one);
    expect(heard.map((a) => a.ok)).toEqual([false, true, true]);
  });
});
