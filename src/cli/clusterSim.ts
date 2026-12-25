// Usage: npm run cluster:sim [-- --seeds <n>] [--from <seed>] [--steps <n>]    three simulated machines and every kind of trouble, one seed after the other
//        npm run cluster:sim -- --seed <n> [--steps <n>]                       one run, told step by step
//        npm run cluster:sim -- --all                                          everything that can happen within small bounds, with the real code
// The three machines run the real protocol, journal, market and engine, each on a simulated disk (src/cluster/simulator.ts, explore.ts, D86).

import { explore, type Bounds } from "../cluster/explore.js";
import { runCluster } from "../cluster/simulator.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["seeds", "seed", "from", "steps"], ["all"]);
if (args.positional.length > 0) fail(`unexpected argument ${args.positional[0]}`);
const steps = intFlag(args, "steps") ?? 400;
const one = intFlag(args, "seed");

/** The largest of these need some minutes and up to 5 GB:  node --max-old-space-size=5000 dist/cli/clusterSim.js --all */
const BOUNDS: readonly Bounds[] = [
  { orders: 2, terms: 2, burnt: 0, restarts: 0, late: 0 },
  { orders: 1, terms: 2, burnt: 0, restarts: 1, late: 0 },
  { orders: 1, terms: 2, burnt: 1, restarts: 0, late: 0 },
  { orders: 1, terms: 2, burnt: 0, restarts: 0, late: 1 },
  { orders: 1, terms: 3, burnt: 0, restarts: 0, late: 0 },
  { orders: 1, terms: 2, burnt: 1, restarts: 1, late: 0 },
  { orders: 1, terms: 2, burnt: 0, restarts: 0, late: 0, old: 1 },
];

let broken = 0;
if (args.switches.has("all")) {
  for (const b of BOUNDS) {
    const r = explore(b);
    console.log(`${b.orders} order(s), ${b.terms} terms, ${b.burnt} burnt, ${b.restarts} restart(s), ${b.late} slow message(s), ${b.old ?? 0} old disk(s): ${r.situations} situations, ${r.steps} steps, ${r.found === undefined ? "nothing goes wrong" : "BROKEN"}`);
    if (r.found === undefined) continue;
    broken++;
    r.found.story.forEach((s, k) => console.log(`${String(k + 1).padStart(3)}. ${s}`));
    console.log(`  => ${r.found.broken}`);
  }
} else if (one !== undefined) {
  const r = runCluster({ seed: one, steps, log: (line) => console.log(line) });
  console.log(r.broken === undefined ? `\nseed ${one}: all promises kept, ${r.events} events, ${r.confirmed} confirmed` : `\nBROKEN: ${r.broken}`);
  if (r.broken !== undefined) broken++;
} else {
  const from = intFlag(args, "from") ?? 1;
  const seeds = intFlag(args, "seeds") ?? 1_000;
  const happened: Record<string, number> = {};
  let events = 0;
  let confirmed = 0;
  for (let seed = from; seed < from + seeds; seed++) {
    const r = runCluster({ seed, steps });
    events += r.events;
    confirmed += r.confirmed;
    for (const [what, n] of Object.entries(r.happened)) happened[what] = (happened[what] ?? 0) + n;
    if (r.broken === undefined) continue;
    broken++;
    console.log(`seed ${seed}: ${r.broken}\n  see it with:  npm run cluster:sim -- --seed ${seed} --steps ${steps}`);
  }
  console.log(`seeds ${from} to ${from + seeds - 1}, ${steps} steps each: ${broken === 0 ? "all promises kept" : `${broken} BROKEN`}`);
  console.log(`${events} events, ${confirmed} orders confirmed. What happened: ${Object.entries(happened).sort((a, b) => b[1] - a[1]).map(([what, n]) => `${what} ${n}`).join(", ")}`);
}
process.exit(broken === 0 ? 0 : 1);
