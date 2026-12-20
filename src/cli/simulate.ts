// Usage: node dist/cli/simulate.js --out <log> [--n <count>] [--seed <int>] [--every <n>] [--checkpoints-out <file>]
//    or: node dist/cli/simulate.js --dir <dir> [--durability none|per-event|batch:N] [--snapshot-every <n>] [--n] [--seed]
// Generates a reproducible random workload, runs it LIVE (sequencer -> log -> engine) and writes the log.
// With --dir it runs the durable exchange (D39-D41): <dir>/log.ndjson plus snapshots, ready for `recover`.
// Randomness and time are injected here, outside the pure core: same --seed => byte-identical log.

import { DurableExchange } from "../exchange/durableExchange.js";
import { LiveExchange } from "../exchange/liveExchange.js";
import { createEmptyLog, FileLogWriter, type Durability } from "../log/eventLog.js";
import { nodeFs } from "../storage/nodeFs.js";
import { stateHash } from "../replay/replay.js";
import { FakeClock } from "../sequencer/sequencer.js";
import type { Command, OrderId, ParticipantId, Price, Qty, Side } from "../domain/types.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["out", "n", "seed", "every", "checkpoints-out", "dir", "durability", "snapshot-every"]);
const dir = args.flags.get("dir");
const out = args.flags.get("out");
if ((out === undefined) === (dir === undefined)) fail("give exactly one of --out <log> or --dir <dir>");
const n = intFlag(args, "n") ?? 200;
const seed = intFlag(args, "seed") ?? 1;
const every = intFlag(args, "every") ?? 25;

/** mulberry32: small seeded PRNG, returns floats in [0, 1). */
function prng(s: number): () => number {
  let a = s >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = prng(seed);
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const side = (): Side => (rand() < 0.5 ? "Buy" : "Sell");
// Participant comes from the id, not from the PRNG, so the stream of random draws (and so the
// commands for a given --seed) is the same as before participants existed.
const who = (id: number): ParticipantId => `P${(id % 3) + 1}` as ParticipantId;

function durability(v: string | undefined): Durability {
  if (v === undefined || v === "per-event") return { kind: "per-event" };
  if (v === "none") return { kind: "none" };
  const m = /^batch:(\d+)$/.exec(v);
  if (m !== null && Number(m[1]) > 0) return { kind: "batch", every: Number(m[1]) };
  return fail(`--durability must be none, per-event or batch:N, got ${v}`);
}

let live: { submit(c: Command): unknown; current(): Parameters<typeof stateHash>[0] };
let lw: LiveExchange | undefined;
let dw: DurableExchange | undefined;
if (out !== undefined) {
  createEmptyLog(out);
  lw = new LiveExchange(new FakeClock(1_000, 1), new FileLogWriter(out), every);
  live = lw;
} else {
  const snapshotEvery = intFlag(args, "snapshot-every");
  dw = DurableExchange.open(nodeFs, dir as string, new FakeClock(1_000, 1), {
    durability: durability(args.flags.get("durability")),
    ...(snapshotEvery === undefined ? {} : { snapshotEvery }),
  });
  if (dw.current().lastSeq !== 0) fail(`${dir} already holds a log (${dw.current().lastSeq} events); use an empty directory`);
  live = dw;
}
const issued: number[] = [];
let nextId = 1;

for (let i = 0; i < n; i++) {
  const r = rand();
  let cmd: Command;
  if (r < 0.6 || issued.length === 0) {
    issued.push(nextId);
    cmd = { type: "NewLimit", orderId: nextId as OrderId, participant: who(nextId++), side: side(), price: int(95, 105) as Price, qty: int(1, 10) as Qty };
  } else if (r < 0.85) {
    cmd = { type: "Cancel", orderId: issued[int(0, issued.length - 1)] as OrderId };
  } else if (r < 0.93) {
    issued.push(nextId);
    cmd = { type: "NewIOC", orderId: nextId as OrderId, participant: who(nextId++), side: side(), price: int(95, 105) as Price, qty: int(1, 10) as Qty };
  } else {
    issued.push(nextId);
    cmd = { type: "NewMarket", orderId: nextId as OrderId, participant: who(nextId++), side: side(), qty: int(1, 5) as Qty };
  }
  live.submit(cmd);
}

dw?.flush();
const cpOut = args.flags.get("checkpoints-out");
if (cpOut !== undefined) {
  if (lw === undefined) fail("--checkpoints-out works with --out only");
  nodeFs.create(cpOut);
  nodeFs.append(cpOut, lw.checkpoints().map((c) => JSON.stringify(c) + "\n").join(""));
}

console.log(`wrote ${n} events to ${out ?? `${dir}/log.ndjson`}`);
console.log(`live stateHash: ${stateHash(live.current())}`);
