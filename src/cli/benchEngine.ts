// Usage: npm run bench:engine [-- --n <commands>] [--only <part of a name>] [--save <file>] [--compare <file>] [--tolerance <factor>]
// Measures the engine alone, one kind of work after the other: no disk, no network. Everything comes from fixed seeds.
// Every kind gets a market of its own. A round without measuring comes first, so that the program is compiled. Then every command is
// timed, and in a last round only all of them together, because looking at the clock takes some time as well.
//
// --save writes the medians to a file, and --compare reads such a file and ends with code 1 if something is slower than before by more
// than the tolerance (default 2 times). Only for the same computer with nothing else to do: that is why no test does this.

import { readFileSync, writeFileSync } from "node:fs";
import { PerformanceObserver } from "node:perf_hooks";
import { Latencies, machine, mb, ms, timed } from "../bench/measure.js";
import { prng } from "../bench/workload.js";
import type { EngineCommand, SeqNo, SequencedEvent } from "../domain/types.js";
import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import { encodeEvent, parseEventLine } from "../log/eventLog.js";
import { QuickRecord } from "../log/quickRecord.js";
import { stateHash } from "../replay/replay.js";
import { encodeSnapshot, decodeSnapshot } from "../storage/snapshot.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["n", "only", "save", "compare", "tolerance"]);
const N = intFlag(args, "n") ?? 100_000;

/** Makes commands with the next free ids. */
class Maker {
  id = 0;
  readonly rand = prng(1);
  constructor(readonly traders: number) {}
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.rand() * (hi - lo + 1));
  }
  order(type: string, side: string, price: number | undefined, qty: number, more: object = {}): EngineCommand {
    return { type, orderId: ++this.id, participant: `t${this.int(1, this.traders)}`, side, ...(price === undefined ? {} : { price }), qty, ...more } as unknown as EngineCommand;
  }
}

type Kind = { readonly before?: (m: Maker) => EngineCommand[]; readonly one: (m: Maker, i: number) => EngineCommand; readonly traders?: number; readonly n?: number };
const each = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
/** `perLevel` orders on each of `levels` prices on both sides of 10000. */
const book = (levels: number, perLevel: number, qty: number) => (m: Maker): EngineCommand[] =>
  each(levels * perLevel * 2, (i) => m.order("NewLimit", i % 2 ? "Buy" : "Sell", 10_000 + (i % 2 ? -1 : 1) * (1 + (Math.floor(i / 2) % levels)), qty));
const both = (m: Maker, i: number, type: string, price: boolean) => m.order(type, i % 2 ? "Buy" : "Sell", price ? 10_000 : undefined, 1);

const KINDS: Record<string, Kind> = {
  "rest: a limit order that finds nobody": { before: book(50, 4, 5), one: (m, i) => m.order("NewLimit", i % 2 ? "Buy" : "Sell", 10_000 + (i % 2 ? -1 : 1) * m.int(1, 50), 1) },
  "trade: two orders meet, every second one trades": { one: (m, i) => both(m, i, "NewLimit", true) },
  "the same with 1000 traders": { traders: 1_000, one: (m, i) => both(m, i, "NewLimit", true) },
  "partial fill of a large order": { before: (m) => [m.order("NewLimit", "Sell", 10_000, 1e9)], one: (m) => m.order("NewLimit", "Buy", 10_000, 1) },
  "through 10 prices, then they are filled again": { one: (m, i) => (i % 11 === 10 ? m.order("NewLimit", "Buy", 10_010, 10) : m.order("NewLimit", "Sell", 10_001 + (i % 11), 1)) },
  "market order": { one: (m, i) => (i % 2 ? m.order("NewMarket", "Buy", undefined, 1) : m.order("NewLimit", "Sell", 10_000, 1)) },
  IOC: { one: (m, i) => (i % 2 ? m.order("NewIOC", "Buy", 10_000, 1) : m.order("NewLimit", "Sell", 10_000, 1)) },
  "FOK that looks at 100 orders": { before: (m) => each(100, () => m.order("NewLimit", "Sell", 10_000, 1)), one: (m) => m.order("NewFOK", "Buy", 10_000, 101) },
  "change: to the end of another price": { before: book(50, 20, 5), one: (m) => ({ type: "Amend", orderId: 2 * m.int(0, 999) + 1, newPrice: 10_000 + m.int(1, 50) }) /* the odd ones sell */ as unknown as EngineCommand },
  cancel: { before: (m) => each(N, (i) => m.order("NewLimit", i % 2 ? "Buy" : "Sell", 10_000 + (i % 2 ? -1 : 1) * m.int(1, 50), 1)), one: (_m, i) => ({ type: "Cancel", orderId: i + 1 }) as unknown as EngineCommand },
  "self-match prevention": { traders: 1, one: (m, i) => both(m, i, "NewLimit", true) },
  "position limit, 1000 orders in the book": {
    before: (m) => [{ type: "ConfigSet", config: { maxAbsPosition: 1_000 } } as unknown as EngineCommand, ...book(50, 10, 1)(m)],
    one: (m, i) => m.order("NewIOC", i % 2 ? "Buy" : "Sell", i % 2 ? 9_000 : 11_000, 1),
  },
  "a book with 100000 orders": { before: book(500, 100, 5), one: (m, i) => (i % 2 ? m.order("NewIOC", "Buy", 10_001, 1) : m.order("NewLimit", "Sell", 10_001, 1)) },
  "closing auction: 2000 orders and the uncross": {
    n: 50,
    before: (m) => each(1, () => m.order("NewLimit", "Buy", 9_000, 1)),
    one: () => ({ type: "PhaseChange", to: "Closed" }) as unknown as EngineCommand,
  },
};

const event = (seq: number, command: EngineCommand): SequencedEvent => ({ seq: seq as SeqNo, ts: seq, command });
/** A market with what has to be there before, and the commands to measure. */
function prepare(kind: Kind): { state: EngineState; events: SequencedEvent[] } {
  const m = new Maker(kind.traders ?? 100);
  const before = kind.before?.(m) ?? [];
  let state = initialState();
  before.forEach((c, i) => (state = stepInPlace(state, event(i + 1, c)).state));
  return { state, events: each(kind.n ?? N, (i) => event(before.length + i + 1, kind.one(m, i))) };
}
/** What the engine answers, so that nobody measures how fast it refuses. */
function answers(kind: Kind): string {
  let { state, events } = prepare(kind);
  const count = new Map<string, number>();
  for (const e of events) {
    const r = stepInPlace(state, e);
    state = r.state;
    for (const type of new Set(r.outputs.map((o) => o.type))) count.set(type, (count.get(type) ?? 0) + 1);
  }
  return [...count].map(([type, n]) => `${type} ${((100 * n) / events.length).toFixed(0)} %`).join(", ");
}
function run(kind: Kind, into?: Latencies): number {
  let { state, events } = prepare(kind);
  globalThis.gc?.();
  if (into === undefined) {
    return timed(() => {
      for (const e of events) state = stepInPlace(state, e).state;
    }).took;
  }
  for (const e of events) state = into.measure(() => stepInPlace(state, e)).state;
  return 0;
}
/** The auction is a whole market each time. */
function auction(into: Latencies): void {
  for (let k = 0; k < 50; k++) {
    const m = new Maker(100);
    let state = initialState();
    let seq = 0;
    const go = (c: object): void => void (state = stepInPlace(state, event(++seq, c as EngineCommand)).state);
    go({ type: "PhaseChange", to: "AuctionInput", referencePrice: 10_000, bandPercent: 5 });
    for (let i = 0; i < 2_000; i++) go(m.order("NewLimit", i % 2 ? "Buy" : "Sell", 10_000 + m.int(-20, 20), m.int(1, 10)));
    into.measure(() => go({ type: "PhaseChange", to: "Closed" }));
  }
}

let gc = 0;
new PerformanceObserver((l) => l.getEntries().forEach((e) => (gc += e.duration))).observe({ entryTypes: ["gc"] });
const medians: Record<string, number> = {};
const show = (name: string, l: Latencies, all?: { took: number; n: number }): void => {
  medians[name] = l.at(50);
  console.log(`${name}\n    ${l}${all === undefined ? "" : `, together ${Math.round((1000 * all.n) / all.took).toLocaleString("en-US")} a second`}`);
};

console.log(`${machine()}\nworkload: seed 1, ${N} commands of each kind, 100 traders unless it says otherwise\n`);
const wanted = (name: string): boolean => name.includes(args.flags.get("only") ?? "");
for (const [name, kind] of Object.entries(KINDS)) {
  if (!wanted(name)) continue;
  const l = new Latencies();
  if (name.startsWith("closing auction")) {
    auction(new Latencies());
    auction(l);
    show(name, l);
    continue;
  }
  const said = answers(kind); // this is also the round that is not measured
  run(kind, new Latencies());
  run(kind, l);
  show(name, l, { took: run(kind), n: kind.n ?? N });
  console.log(`    ${said}`);
}

// What a record costs on its way to the disk and back, and what a state costs.
const { state, events } = prepare(KINDS["trade: two orders meet, every second one trades"] as Kind);
let after = state;
for (const e of events) after = stepInPlace(after, e).state;
const lines = events.map(encodeEvent);
const bytes = new TextEncoder().encode(`${lines[7]}\n`);
const quick = new QuickRecord();
const snapshot = encodeSnapshot(after);
const others: Record<string, [work: (i: number) => unknown, times: number]> = {
  "write a record (text and checksum)": [(i) => encodeEvent(events[i % N] as SequencedEvent), N],
  "read a record in full": [(i) => parseEventLine(lines[i % N] as string), N],
  "read a record the short way": [() => quick.read(bytes, 0, bytes.length), N],
  [`state hash with ${N} ids`]: [() => stateHash(after), 20],
  [`snapshot of the same state as text (${mb(snapshot.length)})`]: [() => encodeSnapshot(after), 20],
  "read that snapshot and check it": [() => decodeSnapshot(snapshot), 20],
};
for (const [name, [work, times]] of Object.entries(others)) {
  if (!wanted(name)) continue;
  for (let i = 0; i < times; i++) work(i);
  const l = new Latencies();
  for (let i = 0; i < times; i++) l.measure(() => work(i));
  show(name, l);
}
await new Promise((r) => setTimeout(r, 10)); // the observer is told later
console.log(`\ngarbage collection in all of this: ${ms(gc)}; highest memory ${mb(process.resourceUsage().maxRSS * 1024)}`);

const save = args.flags.get("save");
if (save !== undefined) writeFileSync(save, `${JSON.stringify(medians, null, 1)}\n`);
const compare = args.flags.get("compare");
if (compare !== undefined) {
  const tolerance = Number(args.flags.get("tolerance") ?? 2);
  if (!(tolerance > 1)) fail("--tolerance must be a number above 1");
  const old = JSON.parse(readFileSync(compare, "utf8")) as Record<string, number>;
  // Below this the clock itself is a good part of what is measured.
  const slower = Object.entries(medians).filter(([name, now]) => now > tolerance * Math.max(old[name] ?? Infinity, 0.0002));
  for (const [name, now] of slower) console.log(`SLOWER: ${name}: ${ms(old[name] as number)} before, ${ms(now)} now`);
  console.log(slower.length === 0 ? `nothing is more than ${tolerance} times slower than in ${compare}` : "");
  process.exitCode = slower.length === 0 ? 0 : 1;
}
