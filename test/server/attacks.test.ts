// Requests of somebody who does not play by the rules, against a real port (D75-D77). After each of them the market has to be the same as
// before, and an ordinary trader must still get in. What the pieces do is tested in names, limits, strictJson and config.test.ts.

import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Server as HttpServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMarketServer, pageHeaders, type HttpOptions } from "../../src/server/http.js";
import { HOUSE, type Market } from "../../src/server/market.js";
import { TOKEN_MS } from "../../src/server/names.js";
import { crcOf, START, type LogReply } from "../../src/server/protocol.js";
import { canonicalState, stateHash } from "../../src/replay/replay.js";
import { Rand } from "../../src/sim/rand.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { AN_HOUR, buy, join, ManualClock, openMarket, turns } from "../support/server.js";

const PAGE = "<!doctype html><title>page</title><script>let a = 1;</script><script type=\"module\">let b = 2;</script>";
const KEY = "the-operators-key-0123456789abcdef";
const JSON_TYPE = { "content-type": "application/json" };
let stop: (() => void) | undefined;
const sockets = new Set<Socket>();
afterEach(() => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  stop?.();
});

type Server = { server: HttpServer; market: Market; clock: ManualClock; port: number; errors: unknown[]; limited: string[]; who: ParticipantId; token: string; call: Call; crc: () => string };
type Call = (method: string, path: string, o?: { token?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; body: Record<string, unknown>; text: string; headers: Headers }>;

async function start(more: Partial<HttpOptions> = {}): Promise<Server> {
  const clock = new ManualClock();
  const market = openMarket(new MemoryFileSystem(), clock);
  const errors: unknown[] = [];
  const limited: string[] = [];
  const server = createMarketServer({ market, page: PAGE, operatorKey: KEY, onError: (e) => errors.push(e), onLimit: (what) => limited.push(what), waitMs: AN_HOUR, ...more });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  stop = () => {
    server.close();
    server.closeAllConnections();
  };
  const { port } = server.address() as AddressInfo;
  const call: Call = async (method, path, { token, body, headers = {}, signal } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : JSON_TYPE), ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, unknown> };
  };
  const { who, token } = join(market, "Asha");
  market.submit(who, buy(90, 1));
  return { server, market, clock, port, errors, limited, who, token, call, crc: () => crcOf((market.read(START) as LogReply).lines.at(-1) as string) };
}

/** A connection of its own. `closed` resolves when the server closes it, with everything that it has sent. */
async function open(port: number): Promise<{ socket: Socket; got: () => string; closed: Promise<string> }> {
  const socket = connect(port, "127.0.0.1");
  sockets.add(socket);
  let text = "";
  socket.on("data", (d) => (text += String(d)));
  socket.on("error", () => {});
  const closed = new Promise<string>((done) => socket.on("close", () => done(text)));
  await once(socket, "connect");
  return { socket, got: () => text, closed };
}
const raw = async (port: number, text: string): Promise<string> => {
  const c = await open(port);
  c.socket.write(text);
  return c.closed;
};
const status = (answer: string): number => Number(/^HTTP\/1.1 (\d+)/.exec(answer)?.[1] ?? 0);

describe("who may do what", () => {
  it("without a token, or with one that is forged, too old or taken back, nothing can be read or sent", async () => {
    const { call, market, clock, token, crc } = await start({ openLog: false });
    const other = join(market, "Ravi").token;
    const [name, ...rest] = token.split(".");
    const forged = [undefined, "x", `${name}.x.y.z`, [Buffer.from("Ravi").toString("base64url"), ...rest].join("."), token.slice(0, -1), `${token}x`, "a".repeat(3_000)];
    const tried = async (t: string | undefined) => {
      const o = t === undefined ? {} : { token: t };
      return [(await call("GET", `/api/log?after=${market.last()}&crc=${crc()}&online=99`, o)).status, (await call("POST", "/api/orders", { ...o, body: buy(91, 1) })).status, (await call("POST", "/api/revoke", { ...o, body: {} })).status];
    };
    const before = market.last();
    for (const t of forged) expect(await tried(t), t).toEqual([401, 401, 401]);
    expect(market.last()).toBe(before);
    expect((await call("GET", "/api/status")).body).toEqual({ market: "sequitur", last: before, online: 0, phase: "Continuous", halted: null, accounts: { newNames: "open", passwords: true } }); // says nothing about anybody

    expect((await call("GET", "/api/log?after=0", { token })).status).toBe(200);
    const fresh = await call("POST", "/api/revoke", { token, body: {} });
    expect(await tried(token)).toEqual([401, 401, 401]);
    expect((await call("GET", "/api/log?after=0", { token: String(fresh.body["token"]) })).status).toBe(200);
    clock.ms += TOKEN_MS;
    expect(await tried(String(fresh.body["token"]))).toEqual([401, 401, 401]);
    const renewed = await call("POST", "/api/join", { body: { name: "Asha", token: fresh.body["token"] } });
    expect((await call("GET", "/api/log?after=0", { token: String(renewed.body["token"]) })).status).toBe(200);
    expect(other).not.toBe(token);
  });

  it("a good token opens only what its owner may do; being the operator is a second question", async () => {
    const { call, market, who, token } = await start();
    const ravi = join(market, "Ravi").token;
    const phase = { type: "PhaseChange", to: "Closed" };
    const key = { "x-operator": KEY };
    const before = market.last();
    const refused: [number, string, Parameters<Call>][] = [
      [403, "a trader changes the phase", ["POST", "/api/orders", { token, body: phase }]],
      [403, "with a wrong key", ["POST", "/api/orders", { token, body: phase, headers: { "x-operator": `${KEY}x` } }]],
      [403, "with the key twice", ["POST", "/api/orders", { token, body: phase, headers: { "x-operator": `${KEY}, ${KEY}` } }]],
      [401, "the key alone does not say who sends the command", ["POST", "/api/orders", { body: phase, headers: key }]],
      [403, "a trader changes the limits", ["POST", "/api/orders", { token, body: { type: "ConfigSet", config: {} } }]],
      [403, "somebody else's order", ["POST", "/api/orders", { token: ravi, body: { type: "Cancel", orderId: 1 } }]],
      [403, "somebody else's order, as operator", ["POST", "/api/orders", { token: ravi, body: { type: "Cancel", orderId: 1 }, headers: key }]],
      [403, "somebody else's name", ["POST", "/api/revoke", { token: ravi, body: { name: "Asha" } }]],
      [401, "the key alone, for a name", ["POST", "/api/revoke", { body: { name: "Asha" }, headers: key }]],
      [400, "a name of the house, as operator", ["POST", "/api/revoke", { token: ravi, body: { name: HOUSE.maker }, headers: key }]],
      [400, "an order for somebody else", ["POST", "/api/orders", { token: ravi, body: buy(90, 1, { participant: who }) }]],
    ];
    for (const [wanted, what, args] of refused) expect((await call(...args)).status, what).toBe(wanted);
    expect(market.last()).toBe(before);
    expect((await call("POST", "/api/revoke", { token: ravi, body: { name: "Asha" }, headers: key })).body).toEqual({ participant: who, name: "Asha", token: expect.any(String) });
    expect(market.who(token)).toBeUndefined();
    expect((await call("POST", "/api/orders", { token: ravi, body: phase, headers: key })).status).toBe(200);
  });

  it("whoever waits with a token that is taken back is told at once, and does not get the news", async () => {
    const { call, market, token, crc } = await start();
    const waiting = call("GET", `/api/log?after=${market.last()}&crc=${crc()}`, { token });
    await expect.poll(() => market.waiting()).toBe(1);
    await call("POST", "/api/revoke", { token, body: {} });
    expect((await waiting).status).toBe(401);
  });

  it("a command that is sent again counts once; on a server that others can reach every command needs a ref for that", async () => {
    const { call, market, token } = await start({ needsRef: true });
    const before = market.last();
    expect((await call("POST", "/api/orders", { token, body: buy(91, 1) })).body).toEqual({ why: "bad request", error: expect.stringContaining("wants a ref") });
    const seqs = new Set<unknown>();
    for (let i = 0; i < 50; i++) seqs.add((await call("POST", "/api/orders", { token, body: buy(91, 1, { ref: "r1" }) })).body["seq"]);
    expect([[...seqs], market.last()]).toEqual([[before + 1], before + 1]);
    expect((await call("POST", "/api/orders", { token, body: buy(92, 1, { ref: "r1" }) })).status).toBe(409);
    expect((await call("POST", "/api/orders", { token: join(market, "Ravi").token, body: buy(91, 1, { ref: "r1" }) })).body["seq"]).toBe(before + 2); // his own r1
  });
});

describe("requests from other pages and under other names", () => {
  it("under a name that the server was not told there is nothing, not even the page (DNS rebinding)", async () => {
    const { port, market } = await start({ names: new Set(["localhost", "127.0.0.1", "[::1]", "market.example"]) });
    const before = market.last();
    const get = (host: string, path = "/api/status") => raw(port, `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`).then(status);
    for (const host of ["localhost", `localhost:${port}`, "LOCALHOST", "127.0.0.1", "[::1]:80", "market.example"]) expect(await get(host), host).toBe(200);
    for (const host of ["attacker.example", "localhost.attacker.example", "market.example.attacker.example", "localhost@attacker.example", "", "a b", "localhost, attacker.example", "[::1", "0.0.0.0"]) {
      for (const path of ["/", "/api/status", "/api/log?after=0"]) expect(await get(host, path), `${host}${path}`).toBe(403);
    }
    expect(status(await raw(port, `POST /api/join HTTP/1.1\r\nHost: attacker.example\r\nContent-Type: application/json\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{"name":"Eve"}`))).toBe(403);
    expect(status(await raw(port, "GET /api/status HTTP/1.1\r\nConnection: close\r\n\r\n"))).toBe(400); // no host at all
    expect(market.last()).toBe(before);
    // A proxy may ask under another name of the server than the page has.
    const join = (origin: string) => raw(port, `POST /api/join HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${origin}\r\nContent-Type: application/json\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{"name":"Eva"}`).then(status);
    expect([await join("https://attacker.example"), await join("https://market.example")]).toEqual([403, 200]);
  });

  it("a browser on the page of another site can change nothing here, whatever it has got hold of", async () => {
    const { call, market, who, token, port } = await start();
    const before = market.last();
    for (const headers of [{ origin: "https://attacker.example" }, { origin: "null" }, { origin: `http://127.0.0.1.attacker.example:${port}` }, { origin: "http://localhost" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
      for (const [path, body] of [["/api/orders", buy(91, 1)], ["/api/join", { name: "Eve" }], ["/api/revoke", {}]] as const) {
        const text = JSON.stringify(body);
        const lines = Object.entries({ host: `127.0.0.1:${port}`, connection: "close", "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": text.length, ...headers }).map(([k, v]) => `${k}: ${v}`);
        expect(status(await raw(port, `POST ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n${text}`)), `${path} ${JSON.stringify(headers)}`).toBe(403);
      }
    }
    expect([market.last(), market.who(token)]).toEqual([before, who]);
    const preflight = await call("OPTIONS", "/api/orders", { headers: { "access-control-request-method": "POST" } });
    expect([preflight.status, [...preflight.headers.keys()].filter((k) => k.startsWith("access-control"))]).toEqual([404, []]);
    // Its own page may, also behind a proxy that speaks TLS.
    for (const origin of [`http://127.0.0.1:${port}`, "https://127.0.0.1"]) expect((await call("POST", "/api/orders", { token, body: buy(91, 1), headers: { origin, "sec-fetch-site": "same-origin" } })).status, origin).toBe(200);
  });

  it("the page may only run its own scripts, talk to its own server, and not be shown in another page", async () => {
    const { call } = await start();
    const page = await call("GET", "/");
    const policy = page.headers.get("content-security-policy") ?? "";
    const hash = createHash("sha256").update("let a = 1;").digest("base64");
    expect(policy).toContain(`default-src 'none'; script-src 'sha256-${hash}' 'sha256-`);
    expect(policy.match(/'sha256-/g)).toHaveLength(2);
    expect(policy).not.toMatch(/script-src[^;]*(unsafe|\*|https:)/);
    for (const rule of ["connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) expect(policy).toContain(rule);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(pageHeaders("<p>no script</p>")["content-security-policy"]).toContain("script-src 'none'");
    for (const path of ["/", "/api/status", "/nothing"]) {
      const { headers } = await call("GET", path);
      expect([headers.get("x-content-type-options"), headers.get("referrer-policy"), headers.get("cache-control"), headers.get("server"), headers.get("x-powered-by")], path).toEqual(["nosniff", "no-referrer", "no-store", null, null]);
    }
  });
});

describe("requests that are not right", () => {
  it("are refused with a reason, change nothing, and never end the server", async () => {
    const { call, market, clock, port, token, errors } = await start();
    const before = canonicalState(market.recovered().state);
    const last = market.last();
    const L = (more: object) => ({ type: "NewLimit", side: "Buy", price: 90, qty: 1, ...more });
    const bodies: unknown[] = [
      "", "null", "[]", "7", '"x"', "{", "[".repeat(900) + "]".repeat(900), `${'{"a":'.repeat(300)}1${"}".repeat(300)}`, "{}", { type: "Nothing" }, { type: "toString" }, { type: "__proto__" }, { type: ["NewLimit"] },
      { side: "Buy", price: 90, qty: 1 }, L({ side: undefined }), L({ side: "buy" }), L({ side: "Hold" }), L({ side: 1 }), L({ side: ["Buy"] }), L({ price: undefined }), L({ qty: undefined }),
      L({ price: "90" }), L({ price: null }), L({ price: true }), L({ price: [90] }), L({ price: {} }), L({ price: 0 }), L({ price: -1 }), L({ price: 1.5 }), L({ price: 2 ** 53 }), L({ qty: 0 }), L({ qty: -5 }), L({ qty: 1e21 }),
      '{"type":"NewLimit","side":"Buy","price":1e999,"qty":1}', '{"type":"NewLimit","side":"Buy","price":90,"qty":9007199254740993}', '{"type":"NewLimit","side":"Buy","price":90,"qty":1,"qty":77}', '{"type":"NewLimit","type":"Cancel","orderId":1}',
      L({ extra: 1 }), L({ postOnly: "yes" }), L({ postOnly: false }), L({ stp: "None" }), L({ participant: "Ravi" }), L({ orderId: 5 }), L({ seq: 9 }), L({ crc: "00000000" }),
      { type: "Cancel" }, { type: "Cancel", orderId: "1" }, { type: "Cancel", orderId: -1 }, { type: "Cancel", orderId: 1.5 }, { type: "Cancel", orderId: 1, side: "Buy" }, { type: "Amend", orderId: 1 }, { type: "Amend", orderId: 1, newTotalQty: 0 }, { type: "Amend", orderId: 1, newQty: 1 }, { type: "Amend", orderId: 1, newTotalQty: 1, newQty: 1 },
      L({ ref: "" }), L({ ref: "a".repeat(33) }), L({ ref: "a b" }), L({ ref: "../x" }), L({ ref: 7 }), L({ ref: null }), L({ ref: { a: 1 } }), L({ ref: "a\n" }), L({ ref: "\u00e4" }),
    ];
    for (const body of bodies) {
      clock.ms += 1_000;
      const r = await call("POST", "/api/orders", { token, body: typeof body === "string" ? body : JSON.stringify(body) });
      expect([400, 404], JSON.stringify(body)).toContain(r.status);
      expect(r.text.length, JSON.stringify(body)).toBeLessThan(2_500); // and never more than what was sent
    }
    for (const name of [undefined, null, 7, "", " ", "a".repeat(33), "a/b", "<b>", "a\nb", "\u0410sha", "x\u0000", ["Asha"], { a: 1 }, "House maker", "LEGACY"]) expect([400, 409], String(name)).toContain((await call("POST", "/api/join", { body: { name } })).status);
    for (const query of ["after=-1", "after=1e3", "after=0x1", "after=1.0", "after= 1", "after=", "after=9999999999999999", "after=0&after=1", "after=0&crc=&crc=", "after=0&foo=1", "crc=zzzzzzzz", "crc=ABCDEF01", "after[]=1", "__proto__=1"]) {
      expect((await call("GET", `/api/log?${query}`, { token })).status, query).toBe(400);
    }
    for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS"]) for (const path of ["/", "/api/orders", "/api/log", "/api/join"]) expect((await call(method, path, { token })).status, `${method} ${path}`).toBe(404);
    for (const path of ["/../names.key", "/names.key", "/log.ndjson", "/..%2f..%2fetc%2fpasswd", "/%2e%2e/names.key", "//etc/passwd", "/api/../names.key", "/api/orders/", "/API/STATUS", "/api/status%00", "/data/market/names.key"]) {
      expect((await call("GET", path, { token })).status, path).toBe(404);
    }
    const head = (first: string, more: string) => raw(port, `${first} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${more}\r\n`);
    expect(status(await head("GET /api/status", `X-A: ${"a".repeat(9_000)}\r\n`))).toBe(431);
    for (const [what, more] of [["two lengths", "Content-Length: 2\r\nContent-Length: 3\r\n\r\n{}"], ["a length and chunks", "Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n{}"], ["an unknown coding", "Transfer-Encoding: xchunked\r\n\r\n{}"], ["a negative length", "Content-Length: -2\r\n\r\n{}"], ["a header without a name", ": x\r\n"], ["a folded header", "X-A: 1\r\n 2\r\n"]]) {
      expect(status(await head("POST /api/join", more as string)), what).toBe(400);
    }
    expect(status(await raw(port, "NONSENSE\r\n\r\n"))).toBe(400);
    expect(await raw(port, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n")).toBe("");
    expect([market.last(), canonicalState(market.recovered().state), errors]).toEqual([last, before, []]);
    expect((await call("POST", "/api/orders", { token, body: buy(91, 1) })).status).toBe(200);
  });

  it("thousands of random ones do the same: what is in the log is a valid command of whoever sent it, or nothing is (fixed seeds)", async () => {
    const plenty = { burst: 1e6, perSecond: 1e6 };
    const { market, clock, port, who, token, errors } = await start({ limits: { requests: plenty, orders: plenty } });
    const rand = new Rand(20261224);
    const odd = [0, -1, 1, 2, 90, 100, 101, 1.5, 1e21, 2 ** 53, null, true, "", "1", "Buy", "Sell", who, "House maker", [], {}, [1], "a".repeat(40), "\u0000", "NewLimit", "CancelBoth"];
    const names = ["type", "orderId", "participant", "side", "price", "qty", "newPrice", "newTotalQty", "newQty", "stp", "postOnly", "ref", "seq", "config", "to", "constructor", "__proto__"];
    const types = ["NewLimit", "NewMarket", "NewIOC", "NewFOK", "Cancel", "Amend", "ConfigSet", "PhaseChange", "x"];
    let accepted = 0;
    for (let i = 0; i < 4_000; i++) {
      // Mostly a good command, of which every other one gets a few fields that are wrong.
      const type = rand.pick(types);
      const order = { type, side: rand.pick(["Buy", "Sell"]), qty: rand.int(1, 20), ...(type === "NewMarket" ? {} : { price: rand.int(80, 120) }) };
      const mine = { type, orderId: rand.int(1, market.last()), ...(type === "Amend" ? { newTotalQty: rand.int(1, 20) } : {}) };
      const command: Record<string, unknown> = rand.chance(5) ? {} : ["Cancel", "Amend"].includes(type) ? mine : order;
      for (let k = rand.chance(50) ? rand.int(1, 3) : 0; k > 0; k--) command[rand.pick(names)] = rand.pick(odd);
      if (rand.chance(10)) delete command[rand.pick(names)];
      let text = JSON.stringify(command);
      if (rand.chance(15)) text = text.slice(0, rand.int(0, text.length)) + rand.pick(["", "}", '"', ",", "\\u12", "\u0007"]) + text.slice(rand.int(0, text.length));
      clock.ms += 1_000;
      const before = market.last();
      const r = await fetch(`http://127.0.0.1:${port}/api/orders`, { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${i % 3_000 === 0 ? token : (market.join("Asha", token) as { value: { token: string } }).value.token}` }, body: text });
      const said = (await r.json()) as { seq?: number; why?: string };
      expect([200, 400, 403, 404, 409, 429], text).toContain(r.status);
      expect(market.last() - before, text).toBe(r.status === 200 && said.seq === before + 1 ? 1 : 0);
      if (r.status !== 200) continue;
      accepted++;
      const line = JSON.parse((market.read({ after: before, crc: crcOf((market.read(START) as LogReply).lines[before - 1] as string) }) as LogReply).lines[0] as string) as { command: { type: string; participant?: string } };
      expect([undefined, who], text).toContain(line.command.participant);
      expect(["ConfigSet", "PhaseChange"], text).not.toContain(line.command.type);
      if (market.last() > 1_900) break; // one answer has no more lines
    }
    expect(accepted).toBeGreaterThan(800);
    expect(errors).toEqual([]);
    expect(stateHash(market.recovered().state)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("no answer to a refused request has a secret or an inner detail in it", async () => {
    const { call, market, token } = await start({ openLog: false });
    const secrets = ["key", KEY, token, token.split(".")[3] as string];
    const answers = await Promise.all([
      call("POST", "/api/orders", { token, body: `{"${token}":` }),
      call("POST", "/api/orders", { token, body: { type: "PhaseChange", to: "Closed" }, headers: { "x-operator": KEY.slice(1) } }),
      call("POST", "/api/join", { body: { name: "Asha", token: `${token}x` } }),
      call("GET", `/${token}`, { token }),
      call("GET", "/api/log", { token: `${token}x` }),
    ]);
    for (const { status: s, text } of answers) {
      expect(s).toBeGreaterThanOrEqual(400);
      for (const secret of secrets.slice(1)) expect(text).not.toContain(secret);
      expect(text).not.toMatch(/\bat .*\.[jt]s\b|node:|\/src\/|ndjson|Error:/);
    }
    expect(market.last()).toBe(2);
  });
});

describe("one client that takes too much", () => {
  it("new names: a few at once, then one now and then; others and everybody with a token still get in", async () => {
    const { call, limited, token } = await start({ behindProxy: true, limits: { joins: { burst: 5, perSecond: 0.01 } } });
    const from = (address: string) => ({ headers: { "x-forwarded-for": address } });
    const enter = (name: string, address: string) => call("POST", "/api/join", { body: { name }, ...from(address) });
    const got = [];
    for (let i = 0; i < 8; i++) got.push((await enter(`Eve${i}`, "203.0.113.9")).status);
    expect(got).toEqual([200, 200, 200, 200, 200, 429, 429, 429]);
    // A nonsense token does not make a new name a return, and what a client writes into the header itself does not count.
    expect((await call("POST", "/api/join", { body: { name: "Eve9", token: "x" }, ...from("203.0.113.9") })).status).toBe(429);
    expect((await enter("Eve10", "198.51.100.1, 203.0.113.9")).status).toBe(429);
    const refused = await enter("Eve11", "203.0.113.9");
    expect([refused.headers.get("retry-after"), refused.body["why"]]).toEqual(["1", "too fast"]);
    expect((await call("POST", "/api/join", { body: { name: "Asha", token }, ...from("203.0.113.9") })).status).toBe(200);
    expect((await enter("Ravi", "203.0.113.10")).status).toBe(200);
    expect(new Set(limited)).toEqual(new Set(["too many new names from this address; try again in a minute"]));
  });

  it("without a proxy that was announced, x-forwarded-for is not believed", async () => {
    const { call } = await start({ limits: { joins: { burst: 2, perSecond: 0.01 } } });
    const got = [];
    for (let i = 0; i < 4; i++) got.push((await call("POST", "/api/join", { body: { name: `Eve${i}` }, headers: { "x-forwarded-for": `203.0.113.${i}` } })).status);
    expect(got).toEqual([200, 200, 429, 429]);
  });

  it("requests of any kind, and commands of all traders together", async () => {
    let now = 0;
    const { call, market, token } = await start({ now: () => now, limits: { requests: { burst: 10, perSecond: 1 }, orders: { burst: 3, perSecond: 1 } } });
    const ravi = join(market, "Ravi").token;
    const got = [];
    for (const t of [token, ravi, token, ravi]) got.push((await call("POST", "/api/orders", { token: t, body: buy(91, 1) })).status);
    expect([got, market.last()]).toEqual([[200, 200, 200, 429], 5]);
    for (let i = 0; i < 6; i++) expect((await call("GET", "/api/status")).status).toBe(200);
    expect((await call("GET", "/api/status")).status).toBe(429);
    now += 1_000;
    expect((await call("POST", "/api/orders", { token, body: buy(91, 1) })).status).toBe(200);
  });

  it("places for waiting: a trader has some of his own, an address some more, and all are given back", async () => {
    const { call, market, token, crc } = await start({ limits: { waitingPerTrader: 2, waitingPerClient: 3 } });
    const ravi = join(market, "Ravi").token;
    const wait = (t: string | undefined) => call("GET", `/api/log?after=${market.last()}&crc=${crc()}`, t === undefined ? {} : { token: t });
    await call("GET", "/api/log?after=0&online=99", { token: ravi }); // a new trader is news for everybody who waits, so he comes first
    await call("GET", "/api/log?after=0&online=99", { token });
    const waiting = [wait(token), wait(token)];
    await expect.poll(() => market.waiting()).toBe(2);
    expect((await wait(token)).body).toEqual({ why: "full", error: "this trader has too many open windows" });
    waiting.push(wait(ravi));
    await expect.poll(() => market.waiting()).toBe(3);
    expect((await wait(ravi)).body["error"]).toBe("too many clients at this address are waiting");
    market.submit(HOUSE.maker, buy(80, 1));
    for (const w of waiting) expect((await w).status).toBe(200);
    const again = [wait(token), wait(token), wait(ravi)];
    await expect.poll(() => market.waiting()).toBe(3);
    market.submit(HOUSE.maker, buy(80, 1));
    await Promise.all(again);
  });

  it("connections: one address gets only a part of them, and all together no more than the server can have", async () => {
    const { port, call, limited } = await start({ limits: { connectionsPerClient: 5, connections: 1_000 } });
    const all = await Promise.all(Array.from({ length: 12 }, () => open(port)));
    let closed = 0;
    for (const c of all) void c.closed.then(() => closed++);
    await expect.poll(() => closed).toBe(7);
    expect(limited).toHaveLength(7);
    for (const c of all) c.socket.destroy();
    await expect.poll(async () => (await call("GET", "/api/status").catch(() => ({ status: 0 }))).status).toBe(200); // the places are free again
    stop?.();

    const few = await start({ limits: { connections: 3 } });
    const more = await Promise.all(Array.from({ length: 6 }, () => open(few.port)));
    await expect.poll(() => few.limited.length).toBe(3);
    for (const c of more) c.socket.destroy();
    await expect.poll(async () => (await few.call("GET", "/api/status").catch(() => ({ status: 0 }))).status).toBe(200);
  });

  it("questions without waiting for the answers, on one connection: it is closed, and nobody else notices (B33)", async () => {
    const { port, market, token, call, crc } = await start();
    const c = await open(port);
    c.socket.pause();
    c.socket.write(`GET /api/log?after=${market.last()}&crc=${crc()} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\n\r\n`.repeat(1_000));
    c.socket.resume();
    await c.closed;
    await expect.poll(() => market.waiting()).toBe(0);
    expect((await call("GET", "/api/log?after=0", { token })).status).toBe(200);
  });

  it("a body without an end is cut off, one that is only too long gets an answer (B33)", async () => {
    const { port, market } = await start();
    const head = "POST /api/join HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n";
    expect(status(await raw(port, `${head}Connection: close\r\nContent-Length: 50000\r\n\r\n${" ".repeat(50_000)}`))).toBe(400);
    const c = await open(port);
    c.socket.write(`${head}Transfer-Encoding: chunked\r\n\r\n`);
    let sent = 0;
    const chunk = `10000\r\n${"x".repeat(65_536)}\r\n`;
    while (!c.socket.destroyed && sent < 1e9) {
      sent += 65_536;
      if (!c.socket.write(chunk)) await Promise.race([once(c.socket, "drain"), c.closed]).catch(() => {});
    }
    expect(sent).toBeLessThan(5e7); // what was on its way is counted, too
    expect(market.last()).toBe(2);
  });

  it("headers and bodies that come slowly, and answers that nobody takes, do not keep a connection for ever", async () => {
    const { server, port, token } = await start({ waitMs: 50, limits: { headersMs: 300, requestMs: 600, replyMs: 1_500 } });
    const [silent, header, body, deaf] = await Promise.all([open(port), open(port), open(port), open(port)]);
    header.socket.write("GET /api/status HTTP/1.1\r\nHost: localhost\r\nX-Slow: ");
    body.socket.write(`POST /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
    const drip = setInterval(() => (header.socket.write("a"), body.socket.write(" ")), 100);
    for (const c of [silent, header, body]) expect([408, 0]).toContain(status(await c.closed)); // they drip for as long as they may, so nothing else ends this
    clearInterval(drip);
    // How soon that is depends on the computer, too. This is what the server has told Node about it: the two limits, and to look every two seconds.
    expect([server.headersTimeout, server.requestTimeout, (server as unknown as { connectionsCheckingInterval: number }).connectionsCheckingInterval]).toEqual([300, 600, 2_000]);
    deaf.socket.destroy();
  });

  it("the long old log: only a few at a time, the others wait their turn, and orders go on (B33)", async () => {
    const { call, market, token, limited } = await start({ limits: { bulk: { atOnce: 1, inLine: 2, perClient: 100 } } });
    while (market.last() < 2_500) market.submit(HOUSE.maker, buy(80, 1));
    const all = await Promise.all(Array.from({ length: 40 }, () => call("GET", "/api/log?after=0", { token })));
    const good = all.filter((r) => r.status === 200);
    expect(good.length).toBeGreaterThanOrEqual(3);
    expect(good.length).toBeLessThan(40);
    for (const r of good) expect((r.body["lines"] as string[]).length).toBe(2_000);
    for (const r of all.filter((x) => x.status !== 200)) expect([r.status, r.body["why"]]).toEqual([503, "full"]);
    const [order] = await Promise.all([call("POST", "/api/orders?after=0", { token, body: buy(91, 1) }), ...Array.from({ length: 5 }, () => call("GET", "/api/log?after=0", { token }))]);
    expect([order.status, order.body["seq"]]).toEqual([200, 2_501]); // whatever becomes of the news, his command is confirmed
    // Whoever hangs up while he is in line leaves no place behind. When somebody is refused, the line is full: this is the moment for all of them to go.
    const [hangUp, before] = [new AbortController(), limited.length];
    const gone: Promise<unknown>[] = [];
    while (limited.length === before) {
      gone.push(call("GET", "/api/log?after=0", { token, signal: hangUp.signal }).catch(() => "gone"));
      await turns(1);
    }
    hangUp.abort();
    expect(await Promise.all(gone)).toContain("gone");
    // The server hears of it a moment later. A place that is never given back would keep this at 503 for ever.
    await expect.poll(async () => (await call("GET", "/api/log?after=0", { token })).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await call("GET", "/api/log?after=0", { token })).status).toBe(200);
  });
});
