// The server as a browser sees it (D58): real requests to a real port.

import { once } from "node:events";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Desk } from "../../src/server/desk.js";
import { createMarketServer } from "../../src/server/http.js";
import { RECENT } from "../../src/server/history.js";
import { HOUSE, type Market } from "../../src/server/market.js";
import { crcOf, type ClusterStatus, type JoinReply, type LogReply, type OrderReply, type Problem, type StatusReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { stateHash } from "../../src/replay/replay.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { AN_HOUR, buy, join, openMarket, readsOf, sell } from "../support/server.js";

const PAGE = `<!doctype html><title>page</title>${"<p>text</p>".repeat(200)}`;
const JSON_TYPE = { "content-type": "application/json" };
let stop: (() => void) | undefined;
afterEach(() => stop?.());

async function start(limits: { waitMs?: number; maxWaiting?: number; cluster?: () => ClusterStatus; desk?: Desk } = {}): Promise<{ market: Market; fs: MemoryFileSystem; base: string; errors: unknown[]; damages: string[]; reads: (client: Socket, bytes: number) => Promise<void> }> {
  const fs = new MemoryFileSystem();
  const market = openMarket(fs);
  const errors: unknown[] = [];
  const damages: string[] = [];
  const server = createMarketServer({ market, page: PAGE, operatorKey: "op-key", onError: (e) => errors.push(e), onDamage: (what) => damages.push(what), waitMs: AN_HOUR, ...limits });
  const reads = readsOf(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  stop = () => {
    server.close();
    server.closeAllConnections();
  };
  return { market, fs, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, errors, damages, reads };
}

/** What a browser does: take a name, send orders, and replay the server's log. */
class Client {
  readonly copy = new Replica();
  participant = ""; // what stands in the log for him
  token = "";
  constructor(readonly base: string) {}
  async enter(name: string): Promise<void> {
    const res = await fetch(`${this.base}/api/join`, { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ name }) });
    ({ participant: this.participant, token: this.token } = (await res.json()) as JoinReply);
  }
  where(): string {
    const { after, crc } = this.copy.position();
    return `after=${after}&crc=${crc}`;
  }
  async order(body: object, headers: Record<string, string> = {}): Promise<OrderReply | Problem> {
    const res = await fetch(`${this.base}/api/orders?${this.where()}`, { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${this.token}`, ...headers }, body: JSON.stringify(body) });
    const r = (await res.json()) as OrderReply | Problem;
    if ("seq" in r) expect(this.copy.absorb(r)).toEqual({ ok: true, value: undefined });
    return r;
  }
  async log(signal?: AbortSignal): Promise<LogReply> {
    const res = await fetch(`${this.base}/api/log?${this.where()}`, { headers: { authorization: `Bearer ${this.token}` }, ...(signal === undefined ? {} : { signal }) });
    const r = (await res.json()) as LogReply;
    expect(this.copy.absorb(r)).toEqual({ ok: true, value: undefined });
    return r;
  }
}

describe("the server", () => {
  it("two traders on two connections trade with each other, and both have the server's state", async () => {
    const { base, market } = await start();
    const [asha, ravi] = [new Client(base), new Client(base)];
    await asha.enter("Asha");
    await ravi.enter("Ravi");
    expect(await asha.order(sell(100, 5))).toMatchObject({ seq: 2, last: 2 });
    const r = (await ravi.order(buy(101, 3))) as OrderReply;
    expect(r.lines).toHaveLength(3); // his own order and what he had missed
    const news = await asha.log();
    expect([news.lines.length, news.online]).toEqual([1, 1]);
    expect(asha.copy.current().risk.positions).toEqual(new Map([[asha.participant, -3], [ravi.participant, 3]]));
    expect(stateHash(asha.copy.current())).toBe(stateHash(ravi.copy.current()));
    expect(await asha.order({ type: "Cancel", orderId: 1 })).toMatchObject({ seq: 4 });
    expect(market.book().asks).toEqual([]);
    const status = (await (await fetch(`${base}/api/status`)).json()) as StatusReply;
    expect(status).toEqual({ market: "sequitur", last: 4, online: 1, phase: "Continuous", halted: null, accounts: { newNames: "open", passwords: true } });
  });

  it("an order that is sent again with its ref is in the log once, and both answers name the same place", async () => {
    const { base, market } = await start();
    const c = new Client(base);
    await c.enter("Asha");
    const order = buy(100, 5, { ref: "k7Qz_-0" });
    expect(await c.order(order)).toMatchObject({ seq: 2, last: 2, lines: { length: 2 } });
    market.submit(HOUSE.maker, buy(99, 1));
    expect(await c.order(order)).toMatchObject({ seq: 2, last: 3, lines: { length: 1 } }); // and what is new since then
    expect(await c.order({ ...order, qty: 6 })).toEqual({ why: "used", error: "this ref belongs to another command" });
    expect(market.last()).toBe(3);
  });

  it("says how far the market is, and what its machine does if it is one of a cluster (D83)", async () => {
    const status = async (base: string): Promise<unknown> => {
      const res = await fetch(`${base}/api/status`);
      expect([res.status, res.headers.get("retry-after")]).toEqual([200, null]);
      return res.json();
    };
    expect(await status((await start()).base)).toEqual({ market: "sequitur", last: 1, online: 0, phase: "Continuous", halted: null, accounts: { newNames: "open", passwords: true } });
    stop?.();
    const cluster = { machine: 2, role: "follower", leader: 1, term: 3 } as const;
    expect(await status((await start({ cluster: () => cluster })).base)).toEqual({ market: "sequitur", last: 1, online: 0, phase: "Continuous", halted: null, accounts: { newNames: "open", passwords: true }, cluster });
  });

  it("hands a request to its desk with everything that proves who has sent it: in a cluster the leader looks at that itself (B41)", async () => {
    const calls: unknown[][] = [];
    const desk: Desk = {
      submit: async (...said) => (calls.push(["submit", ...said]), { ok: false, why: "not confirmed", error: "send it again" }),
      join: async (...said) => (calls.push(["join", ...said]), { ok: false, why: "no leader", error: "nobody leads" }),
      revoke: async (...said) => (calls.push(["revoke", ...said]), { ok: false, why: "not confirmed", error: "ask again" }),
      register: async (...said) => (calls.push(["register", ...said]), { ok: false, why: "not confirmed", error: "ask again" }),
      setPassword: async (...said) => (calls.push(["setPassword", ...said]), { ok: false, why: "not confirmed", error: "ask again" }),
      cancelAfter: async (...said) => (calls.push(["cancelAfter", ...said]), { ok: false, why: "not confirmed", error: "ask again" }),
    };
    const { market, base } = await start({ desk });
    const { who, token } = join(market, "Asha");
    const post = async (path: string, body: object, more: object = {}): Promise<unknown[]> => {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${token}`, ...more }, body: JSON.stringify(body) });
      expect(res.headers.get("retry-after")).toBe("1"); // for all of these it is good to ask again
      return [res.status, await res.json(), calls.splice(0)];
    };
    const [order, key] = [buy(90, 1, { ref: "r1" }), { "x-operator": "op-key" }];
    const [again, askAgain, nobody] = [{ why: "not confirmed", error: "send it again" }, { why: "not confirmed", error: "ask again" }, { why: "no leader", error: "nobody leads" }];
    expect(await post("/api/orders", order)).toEqual([503, again, [["submit", who, order, { token, operator: false }]]]);
    expect(await post("/api/orders", order, key)).toEqual([503, again, [["submit", who, order, { token, operator: true }]]]);
    expect(await post("/api/join", { name: "Ravi", token: "old" })).toEqual([503, nobody, [["join", "Ravi", "old", true]]]);
    expect(await post("/api/revoke", {})).toEqual([503, askAgain, [["revoke", who, { token, operator: false }]]]);
    expect(await post("/api/alive", { cancelAfter: 60 })).toEqual([503, askAgain, [["cancelAfter", who, 60, { token, operator: false }]]]);
    expect(await post("/api/revoke", { name: "Ravi" }, key)).toEqual([503, askAgain, [["revoke", "Ravi", { token, operator: true }]]]);
  });

  it("a client that has everything waits, and gets the next event as soon as it happens", async () => {
    const { base, market } = await start();
    const [asha, ravi] = [new Client(base), new Client(base)];
    await asha.enter("Asha");
    await ravi.enter("Ravi");
    await asha.log();
    const next = asha.log();
    await expect.poll(() => market.waiting()).toBe(1);
    await ravi.order(buy(99, 1));
    expect((await next).lines).toHaveLength(1);
    expect(market.waiting()).toBe(0);
  });

  it("the answer also comes at once if the client does not know how many traders there are", async () => {
    const { base, market } = await start();
    const [asha, ravi] = [new Client(base), new Client(base)];
    for (const [name, c] of [["Asha", asha], ["Ravi", ravi]] as const) {
      await c.enter(name);
      await c.log();
    }
    const ask = async (known: number) => (await (await fetch(`${base}/api/log?${asha.where()}&online=${known}`)).json()) as LogReply;
    for (const wrong of [0, 1, 3]) expect(await ask(wrong)).toEqual({ lines: [], last: 1, online: 2 });
    const waits = ask(2);
    await expect.poll(() => market.waiting()).toBe(1);
    market.submit(HOUSE.maker, buy(100, 1));
    expect((await waits).lines).toHaveLength(1);
  });

  it("after the waiting time the answer is empty, and the client asks again", async () => {
    const { base } = await start({ waitMs: 30 });
    const c = new Client(base);
    await c.log();
    expect(await c.log()).toMatchObject({ lines: [], last: 1 });
  });

  it("a client that goes away does not wait any more", async () => {
    const { base, market } = await start();
    const c = new Client(base);
    await c.log();
    const gone = new AbortController();
    const wait = c.log(gone.signal).catch(() => "gone");
    await expect.poll(() => market.waiting()).toBe(1);
    gone.abort();
    expect(await wait).toBe("gone");
    await expect.poll(() => market.waiting()).toBe(0);
  });

  it("the page comes compressed if the browser wants it, and nothing is kept in caches", async () => {
    const { base } = await start();
    const zipped = await fetch(base);
    expect(await zipped.text()).toBe(PAGE);
    expect([zipped.headers.get("content-encoding"), zipped.headers.get("content-type"), zipped.headers.get("cache-control")]).toEqual(["gzip", "text/html; charset=utf-8", "no-store"]);
    const plain = await fetch(`${base}/`, { headers: { "accept-encoding": "identity" } });
    expect([plain.headers.get("content-encoding"), plain.headers.get("content-length"), await plain.text()]).toEqual([null, String(PAGE.length), PAGE]);
    const head = await fetch(base, { method: "HEAD" });
    expect([head.status, await head.text()]).toEqual([200, ""]);
  });

  it("answers in JSON, which is compressed if it is long and the browser wants it", async () => {
    const { base, market } = await start();
    const status = await fetch(`${base}/api/status`);
    const headers = ["content-type", "x-content-type-options", "vary", "cache-control", "content-encoding"];
    expect(headers.map((h) => status.headers.get(h))).toEqual(["application/json; charset=utf-8", "nosniff", "accept-encoding", "no-store", null]);
    for (let i = 0; i < 30; i++) market.submit(HOUSE.maker, buy(100, 1));
    const long = await fetch(`${base}/api/log`);
    expect([long.headers.get("content-encoding"), ((await long.json()) as LogReply).lines.length]).toEqual(["gzip", 31]);
    const plain = await fetch(`${base}/api/log`, { headers: { "accept-encoding": "identity" } });
    expect([plain.headers.get("content-encoding"), ((await plain.json()) as LogReply).lines.length]).toEqual([null, 31]);
  });

  it("the log starts at the beginning if the client does not say more, and goes on after any event", async () => {
    const { base, market } = await start();
    for (let i = 0; i < 12; i++) market.submit(HOUSE.maker, buy(100, 1));
    const all = (await (await fetch(`${base}/api/log`)).json()) as LogReply;
    expect(all.lines).toHaveLength(13);
    const rest = (await (await fetch(`${base}/api/log?after=11&crc=${crcOf(all.lines[10] as string)}`)).json()) as LogReply;
    expect(rest.lines).toEqual(all.lines.slice(11));
    expect(rest.online).toBe(0); // somebody who only watches is not a trader
  });

  it("only so many clients can wait at a time", async () => {
    const { base, market } = await start({ maxWaiting: 2 });
    const clients = [new Client(base), new Client(base), new Client(base)] as const;
    for (const c of clients) await c.log();
    const [one, two] = [clients[0].log(), clients[1].log()];
    await expect.poll(() => market.waiting()).toBe(2);
    const res = await fetch(`${base}/api/log?${clients[2].where()}`);
    expect([res.status, await res.json()]).toEqual([503, { why: "full", error: "too many clients are waiting" }]);
    market.submit(HOUSE.maker, buy(100, 1));
    expect([(await one).lines.length, (await two).lines.length, (await clients[2].log()).lines.length]).toEqual([1, 1, 1]);
  });

  it("every refusal has a status and a reason, and leaves nothing in the log", async () => {
    const { base, market } = await start();
    const c = new Client(base);
    await c.enter("Asha");
    const auth = { ...JSON_TYPE, authorization: `Bearer ${c.token}` };
    market.submit(c.participant as never, buy(1, 1, { ref: "a" }));
    const post = (path: string, body: string, headers: Record<string, string>) => fetch(base + path, { method: "POST", headers, body });
    /** A good request of so many bytes. */
    const padded = (o: object, bytes: number) => JSON.stringify(o).padEnd(bytes, " ");
    const cases: [number, string, Promise<Response>, string?][] = [
      [400, "bad request", post("/api/orders", "{oops", auth)],
      [400, "bad request", post("/api/orders", "[1]", auth)],
      [400, "bad request", post("/api/orders", "null", auth)],
      [400, "bad request", post("/api/orders", padded(buy(1, 1), 2_001), auth), "a request has at most 2000 bytes"],
      [400, "bad request", post("/api/orders", padded(buy(1, 1), 300_000), auth), "a request has at most 2000 bytes"],
      [400, "bad request", post("/api/orders", JSON.stringify(buy(1, 1)), { ...auth, "content-type": "text/plain" }), "content-type must be application/json"],
      [400, "bad request", post("/api/orders", JSON.stringify(buy(1, 1)), { ...auth, "content-type": "text/plain; application/json" }), "content-type must be application/json"],
      [400, "bad request", post("/api/orders", JSON.stringify(buy(1.5, 1)), auth)],
      [400, "bad request", post("/api/join", "{}", JSON_TYPE)],
      [400, "bad request", post("/api/join", "null", JSON_TYPE)],
      [400, "bad request", post("/api/join", "{oops", JSON_TYPE), "the body is not JSON"],
      [401, "not signed in", post("/api/orders", JSON.stringify(buy(1, 1)), JSON_TYPE)],
      [401, "not signed in", post("/api/orders", JSON.stringify(buy(1, 1)), { ...JSON_TYPE, authorization: "Bearer x.y" })],
      [401, "not signed in", post("/api/orders", JSON.stringify(buy(1, 1)), { ...JSON_TYPE, authorization: `Basic ${c.token}` })],
      [403, "not allowed", post("/api/orders", '{"type":"PhaseChange","to":"Closed"}', auth)],
      [403, "not allowed", post("/api/orders", '{"type":"PhaseChange","to":"Closed"}', { ...auth, "x-operator": "op-kez" })],
      [404, "unknown order", post("/api/orders", '{"type":"Cancel","orderId":7}', auth)],
      [409, "taken", post("/api/join", '{"name":"asha"}', JSON_TYPE)],
      [409, "used", post("/api/orders", JSON.stringify(buy(2, 1, { ref: "a" })), auth)],
      [409, "other log", fetch(`${base}/api/log?after=1&crc=00000000`)],
      [400, "bad request", fetch(`${base}/api/log?after=-1`)],
      [400, "bad request", fetch(`${base}/api/log?after=1x&crc=00000000`)],
      [400, "bad request", fetch(`${base}/api/log?after=1&crc=zz`)],
      [404, "bad request", post("/", "{}", JSON_TYPE)],
      [404, "bad request", fetch(`${base}/api/orders`)],
      [404, "bad request", fetch(`${base}/index.html`)],
    ];
    for (const [status, why, request, error] of cases) {
      const res = await request;
      const body = (await res.json()) as Problem;
      expect([res.status, body.why, body.error]).toEqual([status, why, error ?? expect.stringMatching(/./)]);
    }
    expect(market.last()).toBe(2);
    expect((await post("/api/orders", padded(buy(1, 1), 2_000), auth)).status).toBe(200); // the longest one that is allowed
  });

  it("the operator's key opens the phase commands", async () => {
    const { base, market } = await start();
    const c = new Client(base);
    await c.enter("Asha");
    expect(await c.order({ type: "PhaseChange", to: "Closed" }, { "x-operator": "op-key" })).toMatchObject({ seq: 2 });
    expect(c.copy.current().phase.kind).toBe("Closed");
    expect(market.last()).toBe(2);
  });

  it("an order from a client that does not say where it is in the log only gets its seq", async () => {
    const { base, market } = await start();
    const c = new Client(base);
    await c.enter("Asha");
    for (const [i, query] of ["", "?after=1&crc=00000000", "?after=x"].entries()) {
      const res = await fetch(`${base}/api/orders${query}`, { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${c.token}` }, body: JSON.stringify(buy(10, 1)) });
      expect(await res.json()).toEqual({ seq: 2 + i, lines: [], last: 2 + i, online: 0 });
    }
    expect(crcOf((market.read({ after: 0, crc: "" }) as LogReply).lines[3] as string)).toHaveLength(8);
  });

  it("a request that makes no sense, or that ends in the middle, does no harm", async () => {
    const { base, market, errors, reads } = await start();
    const c = new Client(base);
    await c.enter("Asha");
    const port = Number(new URL(base).port);
    /** Send some text. Then wait until the server closes the connection after its answer, or hang up when the server has read all of it. */
    const raw = async (text: string, waitForAnswer: boolean) => {
      let answer = "";
      const socket = connect(port, "127.0.0.1");
      socket.on("data", (d) => (answer += String(d)));
      socket.on("error", () => {});
      const closed = once(socket, "close");
      await once(socket, "connect");
      socket.write(text);
      if (!waitForAnswer) {
        await reads(socket, Buffer.byteLength(text));
        socket.destroy();
      }
      await closed;
      return answer;
    };
    const host = `Host: x\r\nConnection: close\r\n`;
    for (const address of ["//", "http://["]) {
      expect(await raw(`GET ${address} HTTP/1.1\r\n${host}\r\n`, true)).toMatch(/^HTTP\/1.1 400 [^]*{"why":"bad request","error":"this is not an address"}$/);
    }
    expect(await raw(`GET / HTTP/1.1\r\n${host}\r\n`, true)).not.toMatch(/content-encoding/i); // no accept-encoding
    expect(await raw(`POST /api/join HTTP/1.1\r\n${host}Content-Length: 2\r\n\r\n{}`, true)).toContain("content-type must be application/json");
    const head = `POST /api/orders HTTP/1.1\r\n${host}Authorization: Bearer ${c.token}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n`;
    expect(await raw(`${head}{"type":`, false)).toBe("");
    expect(await raw(head + JSON.stringify(buy(10, 7)), false)).toBe(""); // looks complete, but more was announced
    expect(await c.order(buy(10, 1))).toMatchObject({ seq: 2 });
    expect([errors, market.last()]).toEqual([[], 2]);
  });

  it("an error of the disk is reported and answered with 500", async () => {
    const { base, fs, errors } = await start();
    const c = new Client(base);
    await c.enter("Asha");
    fs.failNextFsync = true;
    const res = await fetch(`${base}/api/orders`, { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${c.token}` }, body: JSON.stringify(buy(10, 1)) });
    expect([res.status, await res.json(), errors.length]).toEqual([500, { why: "stopped", error: "something went wrong on the server" }, 1]);
  });
});

describe("an old part of the log that can't be read any more (D67)", () => {
  it("is said to whoever asks for it; everybody else goes on, and a command that got in is never said to be lost", async () => {
    const { base, market, fs, errors, damages } = await start();
    const asha = new Client(base);
    await asha.enter("Asha");
    while (market.last() < 2 * RECENT + 10) market.submit(HOUSE.maker, buy(100, 1));
    const last = market.last();
    fs.corrupt("live/log.ndjson", 700, "#");

    const get = async (path: string) => (await fetch(`${base}${path}`)).json();
    expect(await get("/api/log?after=0")).toEqual({ why: "damaged", error: "an old part of the server's log can't be read any more" });
    expect((await fetch(`${base}/api/log?after=0`)).status).toBe(503);
    const crc = crcOf((fs.read("live/log.ndjson") as string).trimEnd().split("\n").at(-1) as string);
    expect(((await get(`/api/log?after=${last}&crc=${crc}&online=5`)) as LogReply).last).toBe(last); // somebody who has the old part already

    const order = await fetch(`${base}/api/orders?after=0`, { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${asha.token}` }, body: JSON.stringify(buy(99, 1)) });
    expect([order.status, await order.json()]).toEqual([200, { seq: last + 1, lines: [], last: last + 1, online: expect.any(Number) }]);
    expect(damages.length).toBe(3);
    expect(new Set(damages)).toEqual(new Set(["live/log.ndjson: record 4 can't be read any more"]));
    expect(errors).toEqual([]);
  });
});
