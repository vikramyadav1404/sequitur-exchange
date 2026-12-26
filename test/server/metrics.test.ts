// Is the server alive, is it ready, and what do its numbers say (D93)? And what they must not say.

import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMarketServer, type HttpOptions } from "../../src/server/http.js";
import { Market } from "../../src/server/market.js";
import { Metrics, type Sample } from "../../src/server/metrics.js";
import type { ClusterFigures } from "../../src/server/protocol.js";
import { Watch } from "../../src/server/watch.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { initialState, stepInPlace } from "../../src/engine/engine.js";
import { MemoryFileSystem, type FileSystem } from "../../src/storage/fs.js";
import { parseEventLine } from "../../src/log/eventLog.js";
import type { Output, ParticipantId, SequencedEvent } from "../../src/domain/types.js";
import { AN_HOUR, bodyOf, buy, DIR, join, ManualClock, sell } from "../support/server.js";

/** The numbers in the text of the metrics. Throws if a line is not as the format wants it. */
function read(text: string): Map<string, number> {
  const numbers = new Map<string, number>();
  let family = "";
  for (const line of text.split("\n").slice(0, -1)) {
    const about = /^# (HELP|TYPE) ([a-z][a-z0-9_]*) .+$/.exec(line);
    if (about !== null) {
      if (about[1] === "TYPE") expect(line).toMatch(/ (counter|gauge|histogram)$/);
      family = about[2] as string;
      continue;
    }
    const m = /^([a-z][a-z0-9_]*)(\{(?:[a-z]+="(?:[^"\\\n]|\\["\\n])*",?)+\})? (\S+)$/.exec(line);
    if (m === null || !(m[1] as string).startsWith(family) || numbers.has(`${m[1]}${m[2] ?? ""}`)) throw new Error(`not a good line behind ${family}: ${line}`);
    numbers.set(`${m[1]}${m[2] ?? ""}`, Number(m[3]));
  }
  expect(text.endsWith("\n")).toBe(true);
  return numbers;
}

/** A market that is watched, as `npm run serve` has it. */
function watched(fs: FileSystem = new MemoryFileSystem(), clock = new ManualClock(), cluster?: () => ClusterFigures) {
  const watch = new Watch(5_000);
  const market = Market.open({ fs, dir: DIR, clock, makeKey: () => "key", onEvent: (event, outputs) => watch.event(event, outputs) });
  watch.opened({ market, recoverySeconds: 0.25, isReady: () => market.isOpen(), ...(cluster === undefined ? {} : { cluster }) });
  return { watch, market, clock, numbers: () => read(watch.text()) };
}

describe("the text of the metrics", () => {
  it("has a line about each metric and then its numbers; a histogram counts what is at most so large", () => {
    const m = new Metrics();
    const c = m.counter("a_total", "Has \\ and\na new line.", [{ kind: "x" }]);
    m.gauge("b", "One number.", () => 1.5);
    m.gauge("c", "One for each.", () => [{ labels: { who: 'a "b" \\ \n', n: "1" }, value: 0 }, { labels: {}, value: -Infinity }] as Sample[]);
    const h = m.histogram("d_seconds", "Times.", [0.1, 1]);
    c.add({ kind: "x" });
    c.add({ kind: "y" }, 4);
    for (const x of [0.05, 0.1, 0.5, 1, 7]) h.observe(x);
    expect(m.text()).toBe(
      [
        "# HELP a_total Has \\\\ and\\na new line.", "# TYPE a_total counter", 'a_total{kind="x"} 1', 'a_total{kind="y"} 4',
        "# HELP b One number.", "# TYPE b gauge", "b 1.5",
        "# HELP c One for each.", "# TYPE c gauge", 'c{who="a \\"b\\" \\\\ \\n",n="1"} 0', "c -Inf",
        "# HELP d_seconds Times.", "# TYPE d_seconds histogram", 'd_seconds_bucket{le="0.1"} 2', 'd_seconds_bucket{le="1"} 4', 'd_seconds_bucket{le="+Inf"} 5', "d_seconds_sum 8.65", "d_seconds_count 5", "",
      ].join("\n"),
    );
    for (const name of ["b", "Not good", "9x"]) expect(() => m.gauge(name, "", () => 0), name).toThrow("no good name");
  });
});

describe("what is counted", () => {
  it("is what the log says, worked out by somebody who only has the log; recovery counts nothing again", () => {
    const [fs, clock] = [new MemoryFileSystem(), new ManualClock()];
    const { market, numbers } = watched(fs, clock);
    const who = new Map<string, ParticipantId>();
    const trader = (name: string): ParticipantId => who.get(name) ?? (who.set(name, join(market, name).who).get(name) as ParticipantId);
    const boss = trader("Boss");
    for (const c of haltMix(7, 900, true)) {
      clock.ms += 3_000;
      if ("orderId" in c) market.submit("participant" in c ? trader(c.participant) : (market.stateNow().book.ownerOf(c.orderId) ?? boss), bodyOf(c as never, new Map([[c.orderId, c.orderId]])));
      else market.submit(boss, "participant" in c && c.participant !== undefined ? { ...c, participant: trader(c.participant) } : c, true);
    }
    let state = initialState();
    const all: [SequencedEvent, readonly Output[]][] = [];
    for (const line of (fs.read(`${DIR}/log.ndjson`) as string).split("\n").slice(0, -1)) {
      const e = parseEventLine(line);
      if (!e.ok) throw new Error(e.error);
      const r = stepInPlace(state, e.value);
      state = r.state;
      all.push([e.value, r.outputs]);
    }
    const outputs = all.flatMap(([, o]) => o);
    const fills = outputs.flatMap((o) => (o.type === "Fill" ? [o.qty] : []));
    const now = numbers();
    expect(fills.length).toBeGreaterThan(20);
    expect([now.get("sequitur_trades_total"), now.get("sequitur_traded_lots_total")]).toEqual([fills.length, fills.reduce((a, b) => a + b, 0)]);
    for (const type of new Set(all.map(([e]) => e.command.type))) expect(now.get(`sequitur_commands_total{type="${type}"}`), type).toBe(all.filter(([e]) => e.command.type === type).length);
    const reasons = outputs.flatMap((o) => (o.type === "Rejected" || o.type === "CancelAllRejected" ? [o.reason] : []));
    expect(new Set(reasons).size).toBeGreaterThan(3);
    for (const reason of new Set(reasons)) expect(now.get(`sequitur_rejections_total{reason="${reason}"}`), reason).toBe(reasons.filter((r) => r === reason).length);
    expect([now.get("sequitur_events_total"), now.get("sequitur_log_bytes"), now.get("sequitur_orders_total"), now.get("sequitur_orders_resting"), now.get("sequitur_traders_disabled")]).toEqual(
      [all.length, (fs.read(`${DIR}/log.ndjson`) as string).length, state.book.idCount(), state.book.restingCount(), state.disabled.size]);
    expect([...now].filter(([name, n]) => name.startsWith("sequitur_phase") && n === 1)).toHaveLength(1);
    // After a start the numbers of the market are the same, and the counters begin at 0.
    fs.crash();
    const later = watched(fs, clock).numbers();
    for (const same of ["sequitur_events_total", "sequitur_log_bytes", "sequitur_orders_resting", "sequitur_halted"]) expect(later.get(same), same).toBe(now.get(same));
    expect([later.get("sequitur_trades_total"), later.get("sequitur_recovery_replayed_events"), later.get("sequitur_recovery_seconds")]).toEqual([0, all.length, 0.25]);
  });

  it("says how much the next start has to replay, and how long the disk needs, also when it fails", () => {
    const [fs, watch] = [new MemoryFileSystem(), new Watch()];
    const market = Market.open({ fs: watch.measured(plain(fs)), dir: DIR, clock: new ManualClock(), makeKey: () => "key" });
    watch.opened({ market, recoverySeconds: 0, isReady: () => market.isOpen() });
    const count = () => read(watch.text()).get("sequitur_fsync_seconds_count") as number;
    const { who } = join(market, "Asha");
    market.submit(who, buy(90, 1)); // his line in names.key is written before it
    const before = count();
    market.submit(who, buy(90, 1));
    expect(count()).toBe(before + 1); // one for each command
    expect(read(watch.text()).get("sequitur_snapshot_events")).toBe(0);
    fs.failNextFsync = true;
    expect(() => market.submit(who, buy(90, 1))).toThrow("fsync");
    expect([count(), read(watch.text()).get("sequitur_ready")]).toEqual([before + 2, 0]);
    const again = Market.open({ fs, dir: DIR, clock: new ManualClock(), makeKey: () => "key" });
    again.close();
    expect(again.figures()).toMatchObject({ inSnapshot: again.last(), names: 4, disabled: 0 });
  });

  it("also a mass cancel that is refused as a whole, every part of the work of the disk, and how late the program is, from one question to the next", async () => {
    const { market, watch, numbers } = watched();
    const { who } = join(market, "Asha");
    for (const c of [{ type: "PhaseChange", to: "AuctionInput", referencePrice: 100, bandPercent: 5 }, { type: "PhaseChange", to: "AuctionNoCancel" }]) market.submit(who, c, true);
    market.submit(who, { type: "CancelAll" });
    expect(numbers().get('sequitur_rejections_total{reason="wrong phase"}')).toBe(1);
    const fs = new MemoryFileSystem();
    fs.create("d/a");
    const disk = watch.measured(plain(fs));
    disk.fsync("d/a");
    disk.fsyncDir("d");
    expect(numbers().get("sequitur_fsync_seconds_count")).toBe(2);
    const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const late = () => numbers().get('sequitur_loop_delay_seconds{quantile="1"}') as number;
    for (let i = 0; i < 2; i++) {
      await pause(60);
      for (const end = performance.now() + 150; performance.now() < end; ); // nobody is served in this time
      await pause(60);
      // The next question comes at once, so nothing can have been late since the last one, however busy this computer is.
      expect([late() > 0.1, late()]).toEqual([true, 0]);
    }
  });

  it("in a cluster also what this machine is, and how far the others are", () => {
    const figures: ClusterFigures = { role: "leader", leader: 1, term: 4, entries: 90, confirmed: 88, behind: [{ machine: 2, entries: 0 }, { machine: 3, entries: 17 }], waiting: 2 };
    const now = watched(undefined, undefined, () => figures).numbers();
    const of = (name: string) => [...now].filter(([key]) => key.startsWith(`sequitur_cluster_${name}`)).map(([key, n]) => `${/"(\w+)"/.exec(key)?.[1] ?? ""} ${n}`.trim());
    expect([of("role"), of("leader_known"), of("term"), of("entries"), of("confirmed"), of("behind"), of("unconfirmed")]).toEqual([["leader 1", "follower 0", "unsure 0", "joining 0", "quarantined 0"], ["1"], ["4"], ["90"], ["88"], ["2 0", "3 17"], ["2"]]);
    expect(watched(undefined, undefined, () => ({ ...figures, role: "follower", leader: undefined, behind: [] })).numbers().get("sequitur_cluster_leader_known")).toBe(0);
    expect([...watched().numbers().keys()].some((key) => key.includes("cluster"))).toBe(false);
  });

  it("everything is in the guide, and nothing in the guide is made up", () => {
    const names = (text: string) => new Set(text.match(/\b(sequitur|process|nodejs)_[a-z_]+[a-z]\b/g));
    const figures: ClusterFigures = { role: "leader", leader: 1, term: 1, entries: 0, confirmed: 0, behind: [{ machine: 2, entries: 0 }], waiting: 0 };
    const { watch } = watched(undefined, undefined, () => figures);
    const real = new Set([...watch.text().matchAll(/^# TYPE (\S+) /gm)].map((m) => m[1] as string));
    const guide = names(readFileSync("docs/monitoring.md", "utf8"));
    expect([...real].filter((name) => !guide.has(name))).toEqual([]);
    expect([...guide].filter((name) => !real.has(name.replace(/_bucket$/, "")))).toEqual([]);
  });
});

/** `Watch.measured` copies the functions of a file system, as `nodeFs` has them. */
const plain = (fs: MemoryFileSystem): FileSystem =>
  Object.fromEntries(["read", "reading", "create", "append", "truncate", "rename", "fsync", "fsyncDir", "list", "remove", "mkdir", "copyEnd", "hasOtherName"].map((name) => [name, (fs[name as "read"] as (...a: unknown[]) => unknown).bind(fs)])) as unknown as FileSystem;

// ---------- over HTTP ----------

const [OPERATOR, METRICS] = ["o".repeat(32), "m".repeat(32)];
let stop: (() => void) | undefined;
afterEach(() => stop?.());

async function serve(more: Partial<HttpOptions> = {}) {
  const { watch, market } = watched();
  const server = createMarketServer({
    market, page: "<!doctype html>", operatorKey: OPERATOR, onError: (e) => { throw e; }, waitMs: AN_HOUR, names: new Set(["localhost"]),
    metrics: { text: () => watch.text(), key: METRICS }, onAnswer: (route, status, ms) => watch.answered(route, status, ms), onConnection: (by) => watch.connected(by), onLimit: (what) => watch.limited(what), ...more,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  stop = () => (server.close(), server.closeAllConnections());
  const { port } = server.address() as AddressInfo;
  const ask = async (method: string, path: string, headers: Record<string, string> = {}, body?: string) => {
    const req = request({ port, method, path, agent: false, headers: { host: "localhost", ...headers } }); // a connection for each
    req.end(body);
    const [res] = (await once(req, "response")) as [import("node:http").IncomingMessage];
    const parts: Buffer[] = [];
    for await (const part of res) parts.push(part as Buffer);
    return { status: res.statusCode, type: res.headers["content-type"], text: Buffer.concat(parts).toString() };
  };
  return { market, watch, ask };
}
const JSON_TYPE = { "content-type": "application/json" };

describe("over HTTP", () => {
  it("alive and ready are two questions, for everybody and under every name; a halted market is ready, a closed one is not", async () => {
    const { market, ask } = await serve();
    const both = async () => Promise.all(["/livez", "/readyz"].map(async (path) => ((r) => [r.status, r.text])(await ask("GET", path, { host: "10.0.0.7:8080" }))));
    expect(await both()).toEqual([[200, '{"ok":true}'], [200, '{"ready":true}']]);
    market.submit(join(market, "Boss").who, { type: "Halt" }, true);
    expect(await both()).toEqual([[200, '{"ok":true}'], [200, '{"ready":true}']]);
    expect((await ask("GET", "/api/status", { host: "10.0.0.7:8080" })).status).toBe(403); // everything else wants the right name
    expect([(await ask("HEAD", "/readyz")).status, (await ask("POST", "/livez", JSON_TYPE, "{}")).status]).toEqual([200, 404]);
    market.close();
    expect(await both()).toEqual([[200, '{"ok":true}'], [503, '{"ready":false,"why":"the market is closed"}']]);
    stop?.();
    const why = { now: "no machine leads" as string | undefined };
    const cluster = await serve({ notReady: () => why.now });
    expect((await cluster.ask("GET", "/readyz")).text).toBe('{"ready":false,"why":"no machine leads"}');
    why.now = undefined;
    expect((await cluster.ask("GET", "/readyz")).status).toBe(200);
  });

  it("the numbers need a key: one that is good for nothing else, or the operator's; a trader's token is none", async () => {
    const { market, ask } = await serve();
    const { token, who } = join(market, "Asha");
    const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
    for (const headers of [{}, bearer(token), bearer(""), bearer(METRICS.slice(1)), bearer(`${METRICS}m`), bearer(OPERATOR), { "x-operator": METRICS }]) {
      const r = await ask("GET", "/metrics", headers as Record<string, string>);
      expect([r.status, r.text], JSON.stringify(headers)).toEqual([403, '{"why":"not allowed","error":"this needs the key for the metrics, or the operator\'s"}']);
    }
    const good = await ask("GET", "/metrics", { host: "10.0.0.7", ...bearer(METRICS) });
    expect([good.status, good.type, read(good.text).get("sequitur_events_total")]).toEqual([200, "text/plain; version=0.0.4; charset=utf-8", 1]);
    expect((await ask("GET", "/metrics", { "x-operator": OPERATOR })).status).toBe(200);
    // The key for the numbers opens nothing else.
    expect((await ask("POST", "/api/orders", { ...JSON_TYPE, ...bearer(METRICS) }, '{"type":"Halt"}')).status).toBe(401);
    expect((await ask("POST", "/api/orders", { ...JSON_TYPE, ...bearer(token), "x-operator": METRICS }, '{"type":"Halt"}')).status).toBe(403);
    expect((await ask("GET", "/api/names", { "x-operator": METRICS })).status).toBe(403);
    expect(market.disabledSince(who)).toBeUndefined();
    stop?.();
    const without = await serve({ metrics: { text: () => "x\n", key: undefined } });
    expect([(await without.ask("GET", "/metrics", bearer(""))).status, (await without.ask("GET", "/metrics", bearer("undefined"))).status, (await without.ask("GET", "/metrics", { "x-operator": OPERATOR })).status]).toEqual([403, 403, 200]);
  });

  it("say nothing about a trader, and no request can make them longer", async () => {
    const { market, watch, ask } = await serve({ limits: { requests: { burst: 60, perSecond: 0.001 } } });
    const [asha, ravi] = [join(market, "Asha Verma"), join(market, "Ravi")];
    market.submit(asha.who, buy(99, 5, { ref: "my-own-ref" }));
    market.submit(ravi.who, sell(99, 2));
    await ask("GET", "/api/status");
    const lines = watch.text().split("\n").length;
    for (let i = 0; i < 40; i++) await ask(i % 2 === 0 ? "GET" : "PUT", `/secret-${i}?token=${asha.token}`);
    for (let i = 0; i < 40; i++) await ask("GET", "/api/status"); // some of them are too many
    const text = watch.text();
    for (const secret of ["Asha", "Verma", "Ravi", asha.who, ravi.who, asha.token, "my-own-ref", "secret-", "127.0.0.1", OPERATOR, METRICS]) expect(text, secret).not.toContain(secret);
    const now = read(text);
    expect([now.get('sequitur_http_requests_total{route="other",code="404"}'), now.get('sequitur_http_requests_total{route="GET /api/status",code="200"}')]).toEqual([40, 20]);
    expect(now.get('sequitur_http_requests_total{route="GET /api/status",code="429"}')).toBe(21);
    expect(now.get('sequitur_limits_total{limit="too many requests from this address"}')).toBe(21);
    expect(text.split("\n").length - lines).toBe(3); // "other", 429, and the limit
    expect((await ask("GET", "/livez")).status).toBe(200); // whoever watches is not counted
  });

  it("measure how long a sender waits for his answer, and how many are connected", async () => {
    const { market, watch, ask } = await serve();
    const { token } = join(market, "Asha");
    const send = (body: object) => ask("POST", "/api/orders", { ...JSON_TYPE, authorization: `Bearer ${token}` }, JSON.stringify(body));
    expect([(await send(buy(90, 1))).status, (await send({ type: "x" })).status]).toEqual([200, 400]);
    await expect.poll(() => read(watch.text()).get("sequitur_connections")).toBe(0);
    const now = read(watch.text());
    expect([now.get("sequitur_order_seconds_count"), now.get('sequitur_order_seconds_bucket{le="10"}'), (now.get("sequitur_order_seconds_sum") as number) > 0]).toEqual([2, 2, true]);
    expect([now.get('sequitur_loop_delay_seconds{quantile="0.99"}') as number >= 0, now.get("process_start_time_seconds")]).toEqual([true, 5]);
  });
});
