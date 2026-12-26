// Usage: npm run bench:server [-- --seconds <n>] [--rates 100,500,1000,2000] [--clients 1,100,500] [--history <events>] [--dir <empty dir>] [--fsync per-event|group|batch:N|none]
//                                [--mix usual|trades|cancels|changes]
// Measures the server over HTTP, on a real disk: the requests come from this process, the server runs in another one.
//   orders   new orders, changes and cancels at fixed rates. The time of a request begins when it was due, so a server that stands still
//            does not hide that by holding up the next request
//   news     so many clients come at the same moment, and somebody sends orders. Then all of them wait for the next event, and each one gets
//            it: how long until the last one has it
//   parts    what a token, a limit and a ref cost, without HTTP
// The limits of the server (D76) are lifted here, because they would answer 429 long before it has too much to do. Everything else is
// as in `npm run serve`. Sender and server share the processors of this machine, so with more of them the numbers would be better.

import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { writeLongLog } from "../bench/longLog.js";
import { Latencies, machine, mb, ms, timed } from "../bench/measure.js";
import type { ParticipantId } from "../domain/types.js";
import { createMarketServer, LIMITS } from "../server/http.js";
import { Budgets } from "../server/limits.js";
import { Market } from "../server/market.js";
import { Names } from "../server/names.js";
import { crcOf, type LogReply } from "../server/protocol.js";
import { RefHash, RefTable } from "../server/refTable.js";
import { joinPath } from "../storage/fs.js";
import { nodeFs } from "../storage/nodeFs.js";
import { LOG_NAME } from "../storage/recovery.js";
import { durabilityFlag, fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["seconds", "rates", "clients", "history", "dir", "fsync", "mix", "serve", "durability"]);
const list = (name: string, dflt: string): number[] => (args.flags.get(name) ?? dflt).split(",").map((n) => (Number(n) > 0 ? Number(n) : fail(`--${name} must be numbers with commas between them`)));
const seconds = intFlag(args, "seconds") ?? 5;
const TRADERS = 700; // a server has room for 1000 names, and a long history brings some

/** What six requests in a row are. A change and a cancel take an order that rests; if there is none, the request is an order. */
type Request = "rest" | "trade" | "change" | "cancel" | "status";
const MIXES: Record<string, readonly Request[]> = {
  usual: ["rest", "trade", "trade", "change", "cancel", "status"],
  trades: ["trade", "trade", "trade", "trade", "trade", "trade"],
  cancels: ["rest", "cancel", "rest", "cancel", "rest", "cancel"],
  changes: ["rest", "change", "change", "change", "change", "cancel"],
};
const mix = MIXES[args.flags.get("mix") ?? "usual"] ?? fail(`--mix must be one of ${Object.keys(MIXES).join(", ")}`);

/** What the server process says about itself since it was asked last. */
type Usage = { cpuMs: number; heap: number; rss: number; outside: number; gcMs: number; gcMax: number; delay50: number; delay99: number; delayMax: number };

function server(dir: string): void {
  const plenty = { burst: 1e9, perSecond: 1e9 };
  const market = Market.open({ fs: nodeFs, dir, clock: { now: () => Date.now() }, makeKey: () => "k".repeat(64), durability: durabilityFlag(args) ?? { kind: "per-event" } });
  const s = createMarketServer({
    market,
    page: "<p>page</p>",
    operatorKey: "o".repeat(32),
    onError: (e) => (console.error(e), process.exit(1)),
    openLog: false,
    limits: { ...LIMITS, connections: 10_000, connectionsPerClient: 10_000, waiting: 10_000, waitingPerClient: 10_000, waitingPerTrader: 10_000, requests: plenty, joins: plenty, orders: plenty },
  });
  let gcMs = 0;
  let gcMax = 0;
  new PerformanceObserver((l) => l.getEntries().forEach((e) => ((gcMs += e.duration), (gcMax = Math.max(gcMax, e.duration))))).observe({ entryTypes: ["gc"] });
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  let cpu = process.cpuUsage();
  process.on("message", () => {
    const c = process.cpuUsage(cpu);
    cpu = process.cpuUsage();
    const m = process.memoryUsage();
    const usage: Usage = { cpuMs: (c.user + c.system) / 1000, heap: m.heapUsed, rss: m.rss, outside: m.arrayBuffers, gcMs, gcMax, delay50: delay.percentile(50) / 1e6 - 5, delay99: delay.percentile(99) / 1e6 - 5, delayMax: delay.max / 1e6 - 5 };
    gcMs = gcMax = 0;
    delay.reset();
    process.send?.(usage);
  });
  process.once("disconnect", () => process.exit(0)); // the one who sends has gone
  s.listen(0, "127.0.0.1", () => process.send?.(s.address()));
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 5_000 });
type Reply = { readonly status: number; readonly body: string };
function ask(port: number, method: string, path: string, token?: string, body?: object): Promise<Reply> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const headers = { ...(text === undefined ? {} : { "content-type": "application/json", "content-length": text.length }), ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) };
  return new Promise((done, failed) => {
    const req = http.request({ port, host: "127.0.0.1", method, path, headers, agent }, (res) => {
      let all = "";
      res.setEncoding("latin1");
      res.on("data", (d: string) => (all += d));
      res.on("end", () => done({ status: res.statusCode ?? 0, body: all }));
    });
    req.on("error", failed);
    req.end(text);
  });
}
const seqOf = (line: string): number => Number(/"seq":(\d+)/.exec(line)?.[1]);
const sleep = (time: number) => new Promise((r) => setTimeout(r, time));

async function start(dir: string): Promise<{ child: ChildProcess; port: number; usage: () => Promise<Usage>; tokens: string[] }> {
  const child = fork(fileURLToPath(import.meta.url), ["--serve", dir, "--durability", args.flags.get("fsync") ?? "per-event"], { execArgv: [...process.execArgv, "--expose-gc"] });
  const next = <T>(): Promise<T> => new Promise((r) => child.once("message", (m) => r(m as T)));
  const { port } = await next<{ port: number }>();
  const usage = () => (child.send("usage"), next<Usage>());
  const tokens: string[] = [];
  for (let i = 0; i < TRADERS; i++) {
    const { status, body } = await ask(port, "POST", "/api/join", undefined, { name: `Bench-${i}` });
    if (status !== 200) throw new Error(`trader ${i} can't join: ${body}`);
    tokens.push((JSON.parse(body) as { token: string }).token);
  }
  await usage();
  return { child, port, usage, tokens };
}

const told = (u: Usage, took: number): string =>
  `server: ${((100 * u.cpuMs) / took).toFixed(0)} % of a processor, heap ${mb(u.heap)}, outside it ${mb(u.outside)}, RSS ${mb(u.rss)}, GC ${ms(u.gcMs)} (longest ${ms(u.gcMax)}), loop delay p50 ${ms(u.delay50)}, p99 ${ms(u.delay99)}, longest ${ms(u.delayMax)}`;

async function orders(root: string): Promise<void> {
  const dir = joinPath(root, "orders");
  nodeFs.mkdir(dir);
  const history = intFlag(args, "history") ?? 0;
  if (history > 0) writeLongLog(nodeFs, joinPath(dir, LOG_NAME), history);
  const { child, port, usage, tokens } = await start(dir);
  // Bring the program up to speed first; this is not measured.
  for (let i = 0; i < 3_000; i++) await ask(port, "POST", "/api/orders", tokens[i % TRADERS], { type: "NewLimit", side: i % 2 ? "Buy" : "Sell", price: 100, qty: 1, ref: `w${i}` });
  await sleep(3_000);
  let ref = 0;
  // Every request says where its page is, and brings the news since then with the answer, as from a page that is up to date.
  let at = { after: 0, crc: "" };
  const learn = (body: string): LogReply & { seq?: number } => {
    const r = JSON.parse(body) as LogReply & { seq?: number };
    const line = r.lines.at(-1);
    const seq = line === undefined ? 0 : seqOf(line);
    if (line !== undefined && seq > at.after) at = { after: seq, crc: crcOf(line) };
    return r;
  };
  while (learn((await ask(port, "GET", `/api/log?after=${at.after}&crc=${at.crc}&online=9999`, tokens[0])).body).lines.length > 0);
  for (const rate of list("rates", "100,500,1000,2000")) {
    const kinds = { "new order": new Latencies(), change: new Latencies(), cancel: new Latencies(), status: new Latencies() };
    const codes = new Map<number, number>();
    const mine: { token: string; id: number }[] = []; // orders that rest, so that there is something to change and to cancel
    const send = async (due: number, i: number): Promise<void> => {
      const token = tokens[i % TRADERS] as string;
      const request = mix[i % mix.length] as Request;
      const kind = request === "rest" || request === "trade" ? "new order" : request;
      const old = kind === "change" || kind === "cancel" ? mine.shift() : undefined;
      let reply: Reply;
      if (kind === "status") reply = await ask(port, "GET", "/api/status");
      else if (old !== undefined) reply = await ask(port, "POST", `/api/orders?after=${at.after}&crc=${at.crc}`, old.token, { type: kind === "change" ? "Amend" : "Cancel", orderId: old.id, ...(kind === "change" ? { newTotalQty: 1 } : {}), ref: `b${ref++}` });
      else {
        const rests = request !== "trade";
        const own = `b${ref++}`;
        reply = await ask(port, "POST", `/api/orders?after=${at.after}&crc=${at.crc}`, token, { type: "NewLimit", side: rests || i % 2 ? "Buy" : "Sell", price: rests ? 90 : 100, qty: 2, ref: own });
        const lines = reply.status === 200 ? learn(reply.body).lines : [];
        const line = rests ? lines.find((l) => l.includes(`"ref":"${own}"`)) : undefined;
        if (line !== undefined) mine.push({ token, id: Number(/"orderId":(\d+)/.exec(line)?.[1]) });
      }
      if (kind === "change" && old !== undefined) mine.push(old); // and later somebody cancels it
      if (reply.status === 200) kinds[old === undefined && kind !== "status" ? "new order" : kind].add(performance.now() - due);
      codes.set(reply.status, (codes.get(reply.status) ?? 0) + 1);
    };
    const begin = performance.now();
    const all: Promise<void>[] = [];
    for (let i = 0; ; ) {
      const now = performance.now() - begin;
      if (now > seconds * 1000) break;
      for (; i < (now / 1000) * rate; i++) all.push(send(begin + (i / rate) * 1000, i));
      await sleep(1);
    }
    await Promise.all(all);
    const took = performance.now() - begin;
    console.log(`${rate} requests a second for ${seconds} s: ${all.length} answered in ${ms(took)}, ${[...codes].map(([c, n]) => `${n} x ${c}`).join(", ")}`);
    for (const [name, l] of Object.entries(kinds)) if (l.count() > 0) console.log(`    ${name.padEnd(10)} ${l}`);
    console.log(`    ${told(await usage(), took)}`);
    if (took > (seconds + 3) * 1000) {
      console.log("    the server can't keep up with this rate, so there are no higher ones");
      break;
    }
    await sleep(500);
  }
  child.kill();
}

async function news(root: string): Promise<void> {
  for (const clients of list("clients", "1,100,500")) {
    const dir = joinPath(root, `news${clients}`);
    nodeFs.mkdir(dir);
    const { child, port, usage, tokens } = await start(dir);
    let running = true;
    let wanted = Infinity;
    let have = 0;
    let done = () => {};
    const first = JSON.parse((await ask(port, "GET", "/api/log?after=0&online=9999", tokens[0])).body) as LogReply;
    let { last } = first;
    const client = async (token: string): Promise<void> => {
      let at = { after: first.last, crc: crcOf(first.lines.at(-1) as string) };
      let online = 0;
      while (running) {
        const r = JSON.parse((await ask(port, "GET", `/api/log?after=${at.after}&crc=${at.crc}&online=${online}`, token).catch(() => ({ body: '{"lines":[]}' }))).body) as LogReply;
        online = r.online ?? 0;
        if (r.lines.length > 0) at = { after: at.after + r.lines.length, crc: crcOf(r.lines.at(-1) as string) };
        if (r.lines.length > 0 && at.after >= wanted && ++have === clients) done();
      }
    };
    const all = Array.from({ length: clients }, (_, i) => client(tokens[i % TRADERS] as string));
    const crowd = new Latencies();
    for (let k = 0; k < 20; k++) {
      const t0 = performance.now();
      const r = await ask(port, "POST", "/api/orders", tokens[k], { type: "NewLimit", side: k % 2 ? "Buy" : "Sell", price: 100, qty: 1 });
      crowd.add(performance.now() - t0);
      if (r.status === 200) last++;
    }
    console.log(`${clients} clients come at the same moment: 20 orders one after the other, each answered after ${crowd}`);
    await sleep(1_500);
    await usage();
    const reached = new Latencies();
    const begin = performance.now();
    for (let k = 0; k < seconds * 20; k++) {
      have = 0;
      wanted = ++last;
      const everybody = new Promise<void>((r) => (done = r));
      const t0 = performance.now();
      const r = await ask(port, "POST", "/api/orders", tokens[k % TRADERS], { type: "NewLimit", side: k % 2 ? "Buy" : "Sell", price: 100, qty: 1 });
      if (r.status !== 200) fail(`an order was refused: ${r.body}`);
      await everybody;
      reached.add(performance.now() - t0);
    }
    console.log(`${clients} waiting clients: an event has reached the last one after ${reached}`);
    console.log(`    ${told(await usage(), performance.now() - begin)}`);
    running = false;
    child.kill();
    await Promise.all(all);
  }
}

function parts(): void {
  const N = 200_000;
  const each = (name: string, work: (i: number) => void): void => {
    for (let i = 0; i < N; i++) work(i); // warm up
    const { took } = timed(() => {
      for (let i = 0; i < N; i++) work(i);
    });
    console.log(`    ${name.padEnd(46)} ${((took * 1000) / N).toFixed(2)} us`);
  };
  const names = new Names("k".repeat(64));
  const token = names.token("Asha" as ParticipantId);
  const budget = new Budgets({ burst: 1e9, perSecond: 1e9 }, () => 0);
  const hash = new RefHash(1, 2);
  const table = new RefTable();
  for (let i = 0; i < 1_000_000; i++) {
    hash.sender("trader-1").ref(`r${i}`);
    table.add(hash.part(), hash.tag(), i + 1);
  }
  console.log(`one time each, on average over ${N}`);
  each("check a token (HMAC)", () => names.owner(token));
  each("take from the budget of an address", (i) => budget.take(`10.0.${i % 200}.1`));
  each("look for a ref that is new, among 1000000", (i) => {
    hash.sender("trader-2").ref(`x${i}`);
    table.find(hash.part(), hash.tag(), () => true);
  });
}

const serve = args.flags.get("serve");
if (serve !== undefined) server(serve);
else {
  const root = args.flags.get("dir") ?? mkdtempSync(joinPath(os.tmpdir(), "sequitur-"));
  console.log(`${machine()}\nfsync:    ${args.flags.get("fsync") ?? "per-event"}, files in ${root}\nworkload: ${TRADERS} traders; of six requests: ${mix.join(", ")}\n`);
  parts();
  console.log();
  await orders(root);
  console.log();
  await news(root);
  agent.destroy();
  if (args.flags.get("dir") === undefined) rmSync(root, { recursive: true });
}
