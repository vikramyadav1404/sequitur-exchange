// GET /api/state over a real port (D81): who gets it, and that it fits to the log.

import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createMarketServer, type HttpOptions } from "../../src/server/http.js";
import { crcOf, type LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { decodeState, type StateReply } from "../../src/server/startState.js";
import { stateHash } from "../../src/replay/replay.js";
import { buy, join, ManualClock, openMarket, sell } from "../support/server.js";

let stop: (() => void) | undefined;
afterEach(() => stop?.());

async function start(more: Partial<HttpOptions> = {}) {
  const clock = new ManualClock();
  const market = openMarket(undefined, clock);
  const { who, token } = join(market, "Asha");
  const trade = (n: number) => {
    for (let i = 0; i < n; i++) {
      clock.ms += 1_000;
      if (!market.submit(who, i % 3 === 0 ? sell(100 + (i % 5), 2) : buy(99 + (i % 5), 1)).ok) throw new Error("refused");
    }
  };
  const server = createMarketServer({ market, page: "<p>page</p>", operatorKey: "key", onError: (e) => { throw e; }, openLog: false, ...more });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  stop = () => (server.close(), server.closeAllConnections());
  const { port } = server.address() as AddressInfo;
  const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    new Promise<{ status: number; body: Buffer; headers: http.IncomingHttpHeaders }>((done, failed) => {
      const req = http.request({ port, host: "127.0.0.1", path, method, headers }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (d: Buffer) => parts.push(d));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: Buffer.concat(parts), headers: res.headers }));
      });
      req.on("error", failed);
      req.end();
    });
  return { market, token, trade, get, auth: { authorization: `Bearer ${token}` } };
}

describe("GET /api/state", () => {
  it("is for traders only, like the log, and has no fields", async () => {
    const { get, auth } = await start();
    const status = async (...a: Parameters<typeof get>) => (await get(...a)).status;
    expect([await status("/api/state"), await status("/api/state", { authorization: "Bearer x.y.z.w" }), await status("/api/state", auth), await status("/api/state?after=1", auth), await status("/api/state", auth, "POST")]).toEqual([401, 401, 200, 400, 404]);
    stop?.();
    const open = await start({ openLog: true });
    expect((await open.get("/api/state")).status).toBe(200);
  });

  it("and the log behind it give the server's state, compressed or not, and the same bytes to everybody who comes soon after", async () => {
    const { market, trade, get, auth } = await start();
    trade(300);
    const plain = await get("/api/state", auth);
    trade(700);
    const small = await get("/api/state", { ...auth, "accept-encoding": "gzip" });
    const again = await get("/api/state", { ...auth, "accept-encoding": "gzip" });
    expect([plain.headers["content-encoding"], small.headers["content-encoding"]]).toEqual([undefined, "gzip"]);
    expect(gunzipSync(small.body)).toEqual(plain.body);
    expect(again.body).toEqual(small.body);
    const r = decodeState(JSON.parse(String(plain.body)));
    if (!r.ok) throw new Error(r.error);
    expect((JSON.parse(String(plain.body)) as StateReply).after).toBe(301);
    const copy = new Replica(r.value);
    const { after, crc } = copy.position();
    const log = JSON.parse(String((await get(`/api/log?after=${after}&crc=${crc}`, auth)).body)) as LogReply;
    expect(log.lines).toHaveLength(700);
    expect(copy.absorb(log)).toEqual({ ok: true, value: undefined });
    expect(copy.position().after).toBe(market.last());
    expect(copy.checked()).toBe(log.check?.seq);
    const all = new Replica();
    all.absorb(market.read(all.position()) as LogReply);
    expect(stateHash(copy.current())).toBe(stateHash(all.current()));
  });

  it("waits in the line for long answers, and changes nothing", async () => {
    const { market, trade, get, auth } = await start({ limits: { bulk: { atOnce: 1, inLine: 100, perClient: 2 } } });
    trade(50);
    const last = market.last();
    const all = await Promise.all(Array.from({ length: 12 }, () => get("/api/state", auth)));
    for (const { status } of all) expect([200, 503]).toContain(status);
    expect(all.some(({ status }) => status === 200)).toBe(true);
    expect(market.last()).toBe(last);
    expect((await get("/api/state", auth)).status).toBe(200);
  });

  it("whoever has no place left hears why, for the state and for a long piece of the log", async () => {
    const { market, trade, get, auth } = await start({ limits: { bulk: { atOnce: 1, inLine: 1, perClient: 0 } } });
    trade(250);
    for (const path of ["/api/state", "/api/log?after=0&crc=00000000"]) {
      const { status, body } = await get(path, auth);
      expect([status, JSON.parse(String(body))], path).toEqual([503, { why: "full", error: "too many clients are loading the log" }]);
    }
    // Who is almost up to date needs none.
    const after = market.last() - 10;
    expect((await get(`/api/log?after=${after}&crc=${crcOf(market.lineOf(after))}`, auth)).status).toBe(200);
  });
});
