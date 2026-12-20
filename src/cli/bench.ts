// Usage: npm run bench -- [--n <commands>] [--depth <levels>] [--cancel-ratio <0..1>] [--cross-ratio <0..1>]
//                         [--seed <int>] [--runs <int>] [--warmup <int>] [--levels sorted|ladder|both]
// Measures the matching core (OrderBook.apply) per command on a seeded workload (src/bench/workload.ts).
// Each run starts from the same prefilled book; warm-up runs are not recorded. Latencies go into an
// HDR histogram (hdr-histogram-js) and the CLI prints p50 / p99 / max plus the machine and Node version.
// Results depend on the machine and on what else it is doing: compare runs on the same machine only.

import os from "node:os";
import * as hdr from "hdr-histogram-js";
import { DEFAULT_WORKLOAD, makeWorkload } from "../bench/workload.js";
import type { LevelStructure } from "../book/levelIndex.js";
import { OrderBook } from "../book/orderBook.js";
import type { Price } from "../domain/types.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["n", "depth", "cancel-ratio", "cross-ratio", "seed", "runs", "warmup", "levels"]);
const ratio = (name: string, dflt: number): number => {
  const v = args.flags.get(name);
  if (v === undefined) return dflt;
  const x = Number(v);
  if (!(x >= 0 && x <= 1)) fail(`--${name} must be a number in [0, 1], got ${v}`);
  return x;
};
const n = intFlag(args, "n") ?? 200_000;
const depth = intFlag(args, "depth") ?? DEFAULT_WORKLOAD.depth;
const seed = intFlag(args, "seed") ?? 1;
const runs = intFlag(args, "runs") ?? 5;
const warmupFlag = args.flags.get("warmup");
const warmup = warmupFlag === "0" ? 0 : (intFlag(args, "warmup") ?? 2);
const levelsFlag = args.flags.get("levels") ?? "sorted";
if (!["sorted", "ladder", "both"].includes(levelsFlag)) fail(`--levels must be sorted, ladder or both, got ${levelsFlag}`);
if (depth >= DEFAULT_WORKLOAD.mid) fail(`--depth must be below ${DEFAULT_WORKLOAD.mid}`);

const workload = makeWorkload({ ...DEFAULT_WORKLOAD, n, depth, seed, cancelRatio: ratio("cancel-ratio", DEFAULT_WORKLOAD.cancelRatio), crossRatio: ratio("cross-ratio", DEFAULT_WORKLOAD.crossRatio) });
const mid = DEFAULT_WORKLOAD.mid;
// The ladder band covers every price the workload can produce.
const structures: [string, LevelStructure][] = [];
if (levelsFlag !== "ladder") structures.push(["sorted array", { kind: "sorted" }]);
if (levelsFlag !== "sorted") structures.push(["tick ladder", { kind: "ladder", lo: (mid - depth) as Price, hi: (mid + depth) as Price }]);

const cpus = os.cpus();
console.log(`machine: ${cpus[0]?.model.trim() ?? "unknown cpu"} (${cpus.length} logical cores), ${os.platform()} ${os.arch()}, ${Math.round(os.totalmem() / 2 ** 30)} GiB`);
console.log(`node:    ${process.version}`);
console.log(`workload: seed=${seed} commands=${n} depth=${depth} cancel-ratio=${ratio("cancel-ratio", DEFAULT_WORKLOAD.cancelRatio)} cross-ratio=${ratio("cross-ratio", DEFAULT_WORKLOAD.crossRatio)} prefill=${workload.prefill.length} orders`);
console.log(`runs:    ${warmup} warm-up (not recorded) + ${runs} measured, per-command latency in nanoseconds\n`);

let checksum = 0; // keeps the work observable so it cannot be optimised away
function run(structure: LevelStructure, into: hdr.Histogram | null): void {
  const book = new OrderBook(structure);
  for (const c of workload.prefill) book.apply(c);
  for (const c of workload.commands) {
    const t0 = process.hrtime.bigint();
    const out = book.apply(c);
    const dt = Number(process.hrtime.bigint() - t0);
    checksum += out.length;
    into?.recordValue(Math.max(1, dt));
  }
}

const fmt = (ns: number) => (ns >= 1_000_000 ? `${(ns / 1_000_000).toFixed(2)} ms` : ns >= 1_000 ? `${(ns / 1_000).toFixed(2)} µs` : `${ns} ns`);
for (const [name, structure] of structures) {
  for (let i = 0; i < warmup; i++) run(structure, null);
  const all = hdr.build({ numberOfSignificantValueDigits: 3 });
  console.log(`${name}`);
  for (let r = 1; r <= runs; r++) {
    const h = hdr.build({ numberOfSignificantValueDigits: 3 });
    run(structure, h);
    console.log(`  run ${r}: p50 ${fmt(h.getValueAtPercentile(50))}  p99 ${fmt(h.getValueAtPercentile(99))}  max ${fmt(h.maxValue)}`);
    all.add(h);
  }
  console.log(`  all:   p50 ${fmt(all.getValueAtPercentile(50))}  p99 ${fmt(all.getValueAtPercentile(99))}  max ${fmt(all.maxValue)}  (${all.totalCount} commands)\n`);
}
console.log(`(checksum ${checksum})`);
