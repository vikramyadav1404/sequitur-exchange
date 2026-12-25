// Usage: npm run sim -- [--seeds <n>] [--start <seed>] [--steps <k>]   run n seeds (default 100 from seed 1, 200 steps each)
//    or: npm run sim -- --seed <s> [--steps <k>] [--trace]             run one seed; --trace prints every step
// With --growing every run has marks between its snapshots, and snapshots in the format for large states (D69). With --chain it has a `log.chain`, too (D97).
// Deterministic simulation of the durable exchange (D48): each seed decides the commands, power cuts,
// failed fsyncs, flipped bits and restarts. For every failing seed it prints what went wrong, a short
// list of steps that still fails, and the command that runs that seed again. Exit code 1 if any seed failed.

import { chained, DEFAULT_STEPS, growing, planFor, showSettings } from "../sim/plan.js";
import { shrink } from "../sim/shrink.js";
import { addStats, NO_STATS, showStats, simulate } from "../sim/simulator.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["seeds", "start", "steps", "seed"], ["trace", "growing", "chain"]);
if (args.positional.length > 0) fail(`unexpected argument ${args.positional[0]}`);
const one = intFlag(args, "seed");
if (one !== undefined && (args.flags.has("seeds") || args.flags.has("start"))) fail("give either --seed or --seeds/--start, not both");
const trace = args.switches.has("trace");
if (trace && one === undefined) fail("--trace needs --seed <s>");
const steps = intFlag(args, "steps") ?? DEFAULT_STEPS;
const start = one ?? intFlag(args, "start") ?? 1;
const count = one === undefined ? (intFlag(args, "seeds") ?? 100) : 1;

if (start + count - 1 > 0xffffffff) fail("seeds go up to 4294967295 (32 bits)");

const print = (line: string): void => console.log(line);
print(`${count === 1 ? `seed ${start}` : `seeds ${start} to ${start + count - 1}`}, ${steps} steps each`);

let total = NO_STATS;
let failed = 0;
for (let seed = start; seed < start + count; seed++) {
  const grown = args.switches.has("growing") ? growing(planFor(seed, steps)) : planFor(seed, steps);
  const plan = args.switches.has("chain") ? chained(grown) : grown;
  if (trace) print(showSettings(plan));
  const { failure, stats } = simulate(plan, trace ? print : undefined);
  total = addStats(total, stats);
  if (failure === undefined) continue;
  failed++;
  const small = shrink(plan);
  print(`\nseed ${seed} FAILED at step ${failure.step}: ${failure.reason}`);
  print(`shortest failing list found (${small.steps.length} of ${steps} steps, ${showSettings(plan)}):`);
  simulate(small, print);
  print(`run it again: npm run sim -- --seed ${seed} --steps ${steps}${args.switches.has("growing") ? " --growing" : ""}${args.switches.has("chain") ? " --chain" : ""} --trace`);
}

print(`\n${failed === 0 ? `all ${count} seed(s) passed` : `${failed} of ${count} seed(s) FAILED`}`);
print(showStats(total));
if (failed > 0) process.exit(1);
