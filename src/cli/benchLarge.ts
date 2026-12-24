// Usage: npm run bench:large [-- --events <n>] [--outputs <n>] [--commands <n>] [--runs <n>] [--dir <empty dir>]
// Measures what large events and long logs cost, on a real disk, and checks the results on the way:
//   events    a log with so many events (default 1000000) is written, recovered, replayed, saved as a snapshot and recovered again
//   outputs   one event has so many outputs (default 130000)
//   commands  so many commands go through the server's market one after the other (default 200000)
// Everything is made from seeds, so every run does the same work. Every part has a process of its own, so that its memory can be told
// from the others'. "highest memory" is the most that the whole process had, with Node itself. The numbers depend on the machine
// and on what else it is doing: compare runs on the same machine only.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import * as hdr from "hdr-histogram-js";
import type { ParticipantId } from "../domain/types.js";
import { longStream, TRADERS, writeLongLog } from "../bench/longLog.js";
import { DurableExchange } from "../exchange/durableExchange.js";
import type { Durability } from "../log/eventLog.js";
import { replayFile, stateHash } from "../replay/replay.js";
import { Market } from "../server/market.js";
import { LARGE_EVENTS } from "../sim/largeEvents.js";
import { joinPath } from "../storage/fs.js";
import { nodeFs } from "../storage/nodeFs.js";
import { LOG_NAME, recover } from "../storage/recovery.js";
import { readSnapshot, writeSnapshot } from "../storage/snapshot.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["events", "outputs", "commands", "runs", "dir", "part", "of"]);
const events = intFlag(args, "events") ?? 1_000_000;
const outputs = intFlag(args, "outputs") ?? 130_000;
const commands = intFlag(args, "commands") ?? 200_000;
const runs = intFlag(args, "runs") ?? 3;

const ms = (n: number): string => (n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : n >= 10 ? `${n.toFixed(0)} ms` : `${n.toFixed(3)} ms`);
const mb = (n: number): string => `${(n / 2 ** 20).toFixed(0)} MB`;
const highest = (): string => `highest memory ${mb(process.resourceUsage().maxRSS * 1024)}`;
function timed<T>(work: () => T): { result: T; took: number } {
  const t0 = performance.now();
  const result = work();
  return { result, took: performance.now() - t0 };
}
/** Latencies in nanoseconds. */
class Latencies {
  private readonly h = hdr.build({ numberOfSignificantValueDigits: 3 });
  measure<T>(work: () => T): T {
    const t0 = process.hrtime.bigint();
    const result = work();
    this.h.recordValue(Math.max(1, Number(process.hrtime.bigint() - t0)));
    return result;
  }
  toString(): string {
    const at = (p: number) => ms(this.h.getValueAtPercentile(p) / 1e6);
    return `p50 ${at(50)}, p95 ${at(95)}, p99 ${at(99)}, max ${ms(this.h.maxValue / 1e6)} (${this.h.totalCount} times)`;
  }
}
const clock = { now: () => 0 };

/** Each of them runs in a process of its own, prints what it has measured, and in the last line what has to be the same every time. */
const PARTS: Record<string, (dir: string) => string> = {
  "write the log": (dir) => {
    const log = joinPath(dir, LOG_NAME);
    const { took } = timed(() => writeLongLog(nodeFs, log, events));
    console.log(`${events} events, ${mb(statSync(log).size)}, ${ms(took)}`);
    return "";
  },
  "recover, no snapshot": (dir) => {
    const { result, took } = timed(() => recover(nodeFs, dir));
    console.log(`${ms(took)}, ${Math.round(events / (took / 1000))} events a second, ${highest()}`);
    return stateHash(result.state);
  },
  replay: (dir) => {
    const { result, took } = timed(() => replayFile(joinPath(dir, LOG_NAME), () => {}));
    console.log(`${ms(took)}, ${highest()}`);
    return stateHash(result);
  },
  "write and read a snapshot": (dir) => {
    const r = recover(nodeFs, dir);
    const write = new Latencies();
    const read = new Latencies();
    const hash = new Latencies();
    let name = "";
    for (let i = 0; i < 10; i++) {
      name = write.measure(() => writeSnapshot(nodeFs, dir, r.state, r.logEnd.sum));
      const back = read.measure(() => readSnapshot(nodeFs, joinPath(dir, name)));
      if (!back.ok || hash.measure(() => stateHash(back.value.state)) !== stateHash(r.state)) fail(`the snapshot is not what was written: ${back.ok ? "another state" : back.error}`);
    }
    console.log(`${r.state.book.idCount()} order ids, ${mb(statSync(joinPath(dir, name)).size)}\n    write ${write}\n    read  ${read}\n    state hash alone ${hash}`);
    return stateHash(r.state);
  },
  "recover from the snapshot": (dir) => {
    const { result, took } = timed(() => recover(nodeFs, dir));
    if (result.replayed !== 0) fail("the snapshot was not used");
    console.log(`${ms(took)}, ${highest()}`);
    return stateHash(result.state);
  },
  "open as the server": (dir) => {
    const { result: market, took } = timed(() => Market.open({ fs: nodeFs, dir, clock, makeKey: () => "k".repeat(64) }));
    console.log(`${ms(took)}, ${highest()}`);
    return stateHash(market.recovered().state);
  },
  "large events": (dir) => {
    for (const name of ["sweep", "selfMatch", "uncross"]) {
      const at = joinPath(dir, name);
      const list = (LARGE_EVENTS[name] as NonNullable<(typeof LARGE_EVENTS)[string]>)(outputs);
      const open = () => DurableExchange.open(nodeFs, at, clock, { durability: { kind: "none" } });
      const live = open();
      const last = list.pop();
      for (const c of list) live.submit(c);
      const event = timed(() => live.submit(last as NonNullable<typeof last>));
      const text = timed(() => event.result.outputs.reduce((n, o) => n + JSON.stringify(o).length, 0));
      live.flush();
      const again = timed(open);
      if (stateHash(again.result.current()) !== stateHash(live.current())) fail(`${name}: another state after the restart`);
      console.log(`${name}: ${event.result.outputs.length} outputs in ${ms(event.took)}, as JSON ${mb(text.result)} in ${ms(text.took)}, start after it ${ms(again.took)}`);
    }
    console.log(highest());
    return "ok";
  },
  "append and apply": (dir) => {
    for (const d of [{ kind: "none" }, { kind: "batch", every: 100 }, { kind: "per-event" }] as const satisfies readonly Durability[]) {
      const ex = DurableExchange.open(nodeFs, joinPath(dir, d.kind), clock, { durability: d });
      const next = longStream();
      const one = new Latencies();
      for (let i = 0; i < (d.kind === "none" ? 50_000 : 5_000); i++) {
        const c = next();
        one.measure(() => ex.submit(c));
      }
      console.log(`fsync ${d.kind}${d.kind === "batch" ? `:${d.every}` : ""}: ${one}`);
    }
    return "ok";
  },
  "a long life": (dir) => {
    // The market of the server, from new. No fsync here: this is about the program, and "append and apply" shows the disk.
    let now = 0;
    const market = Market.open({ fs: nodeFs, dir, clock: { now: () => now }, makeKey: () => "k".repeat(64), durability: { kind: "none" } });
    const next = longStream();
    const orders = new Map<number, { readonly id: number; readonly who: ParticipantId }>(); // by their id in the stream
    let given = 0; // the server numbers new orders 1, 2, 3, ...
    for (let tenth = 1; tenth <= 10; tenth++) {
      const one = new Latencies();
      const t0 = performance.now();
      for (let i = 0; i < commands / 10; i++) {
        now += 1000;
        const c = next();
        let r: ReturnType<Market["submit"]>;
        if ("participant" in c) {
          const { orderId, participant: who, ...body } = c;
          r = one.measure(() => market.submit(who, body));
          orders.set(orderId, { id: ++given, who });
          orders.delete(orderId - 100);
        } else {
          const order = orders.get(c.orderId);
          if (order === undefined) fail(`no order ${c.orderId}`);
          r = one.measure(() => market.submit(order.who, { ...c, orderId: order.id }));
        }
        if (!r.ok && r.why !== "unknown order") fail(r.error); // the engine had refused this order, so nobody can cancel it
      }
      globalThis.gc?.();
      const m = process.memoryUsage();
      console.log(`${String(tenth * 10).padStart(4)}%: event ${market.last()}, ${one}, ${ms(performance.now() - t0)}, heap ${mb(m.heapUsed)}, outside it ${mb(m.arrayBuffers)}`);
    }
    market.close();
    return "ok";
  },
};

const part = args.flags.get("part");
if (part !== undefined) {
  const last = (PARTS[part] ?? fail(`there is no part ${part}`))(args.flags.get("of") ?? fail("--of <dir>"));
  console.log(`same: ${last}`);
} else {
  const given = args.flags.get("dir");
  if (given !== undefined && nodeFs.list(given).length > 0) fail(`${given} is not empty`);
  if (given !== undefined) nodeFs.mkdir(given);
  const root = given ?? mkdtempSync(joinPath(os.tmpdir(), "sequitur-"));
  const cpus = os.cpus();
  console.log(`machine:  ${cpus[0]?.model.trim() ?? "unknown cpu"} (${cpus.length} logical cores), ${mb(os.totalmem())}`);
  console.log(`system:   ${os.type()} ${os.release()} ${os.arch()}, files in ${root}`);
  console.log(`node:     ${process.version}, heap limit ${mb(v8.getHeapStatistics().heap_size_limit)}`);
  console.log(`workload: seed 1, ${TRADERS} traders, --events ${events} --outputs ${outputs} --commands ${commands}, ${runs} run(s) of every start\n`);
  const results = new Set<string>();
  const run = (name: string, dir: string, times = 1): string => {
    let same = "";
    for (let i = 0; i < times; i++) {
      const passed = ["events", "outputs", "commands"].flatMap((f) => (args.flags.has(f) ? [`--${f}`, args.flags.get(f) as string] : []));
      const child = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), "--part", name, "--of", dir, ...passed], { encoding: "utf8" });
      if (child.status !== 0) fail(`${name}: ${child.stderr || `ended with ${child.signal}`}`);
      const lines = child.stdout.trimEnd().split("\n");
      same = (lines.pop() as string).slice("same: ".length);
      console.log(`${name}${times > 1 ? ` (${i + 1})` : ""}\n${lines.map((l) => `    ${l}`).join("\n")}`);
      if (/^[0-9a-f]{64}$/.test(same)) results.add(same);
    }
    return same;
  };
  const long = joinPath(root, "long");
  nodeFs.mkdir(long);
  run("write the log", long);
  run("recover, no snapshot", long, runs);
  run("replay", long);
  run("write and read a snapshot", long);
  run("recover from the snapshot", long, runs);
  run("open as the server", long, runs);
  console.log(results.size === 1 ? `    state hash the same every time: ${[...results][0]}\n` : fail(`different states: ${[...results].join(", ")}`));
  for (const name of ["large events", "append and apply", "a long life"]) {
    nodeFs.mkdir(joinPath(root, name.replaceAll(" ", "-")));
    run(name, joinPath(root, name.replaceAll(" ", "-")));
  }
  if (given === undefined) rmSync(root, { recursive: true });
}
