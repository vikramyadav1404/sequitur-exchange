// SIMULATION PLAN (D48): what one seed does. The whole plan is made before the run starts, as a plain
// list of steps, so a failing run can be replayed from its seed and shrunk by dropping steps.
// Any sublist of a plan is a valid plan: a step that makes no sense at some point does nothing.

import type { Durability } from "../log/eventLog.js";
import { assertNever, type EngineCommand } from "../domain/types.js";
import { CommandSource } from "./commands.js";
import { Rand } from "./rand.js";

export type SimStep =
  /** Send one command. If the exchange is down it is started first. */
  | { readonly kind: "submit"; readonly command: EngineCommand }
  /** Write a snapshot now (besides the periodic ones). */
  | { readonly kind: "snapshot" }
  /** Power cut: only fsynced data survives, plus `keep` of each file's unsynced tail (a number is taken modulo the tail length + 1). */
  | { readonly kind: "crash"; readonly keep: "none" | "all" | number }
  /** Make the n-th fsync from now fail. */
  | { readonly kind: "failFsync"; readonly nth: number }
  /** Flip one bit on disk: of the log, or of the `file`-th newest snapshot (both numbers are taken modulo what exists). */
  | { readonly kind: "flip"; readonly target: "log" | "snapshot"; readonly file: number; readonly at: number; readonly bit: number }
  /** Kill the process if it is running (no power cut), then recover and reopen. */
  | { readonly kind: "restart" };

export type SimPlan = {
  readonly seed: number;
  readonly durability: Durability;
  readonly snapshotEvery: number | undefined;
  /** As in DurableOptions (D69). A plan from a seed has none of these; `growing` adds them. */
  readonly snapshotGrowth?: number;
  readonly largeSnapshots?: number;
  /** With `log.chain`, and a head in it after so many events (D97); `chained` adds it. */
  readonly sealEvery?: number;
  readonly steps: readonly SimStep[];
};

export const DEFAULT_STEPS = 200;

const BIG = 1_000_000_000; // large enough that "modulo the file length" reaches every offset

/** The plan of a seed. A longer plan of the same seed starts with the shorter one. */
export function planFor(seed: number, count: number = DEFAULT_STEPS): SimPlan {
  const rand = new Rand(seed);
  const durability = rand.pick<Durability>([{ kind: "per-event" }, { kind: "batch", every: rand.int(2, 8) }, { kind: "none" }]);
  const snapshotEvery = rand.chance(35) ? undefined : rand.int(1, 25);
  // Each seed also picks how often each fault happens, sometimes never. Runs without bit flips keep
  // long logs; runs with many crashes test short ones.
  const often = () => rand.pick([0, 2, 6]);
  const kinds: readonly (readonly [number, SimStep["kind"]])[] = [
    [80, "submit"],
    [often(), "snapshot"],
    [often(), "crash"],
    [often(), "failFsync"],
    [often(), "flip"],
    [often(), "restart"],
  ];
  const commands = new CommandSource(rand, seed % 2 === 0, seed % 5 === 0); // half of the seeds have the amends of older logs only, and a fifth has halts and mass cancels
  const step = (kind: SimStep["kind"]): SimStep => {
    switch (kind) {
      case "submit":
        return { kind, command: commands.next() };
      case "snapshot":
      case "restart":
        return { kind };
      case "crash":
        return { kind, keep: rand.pick(["none", "all", rand.int(0, BIG), rand.int(0, BIG)] as const) };
      case "failFsync":
        return { kind, nth: rand.int(1, 3) };
      case "flip":
        return { kind, target: rand.pick(["log", "snapshot"] as const), file: rand.int(0, 3), at: rand.int(0, BIG), bit: rand.int(0, 6) };
      default:
        return assertNever(kind);
    }
  };
  return { seed, durability, snapshotEvery, steps: Array.from({ length: count }, () => step(rand.weighted(kinds))) };
}

/** The same plan with marks between the snapshots, and with every snapshot in the format for large states (D69). */
export const growing = (plan: SimPlan): SimPlan => ({ ...plan, snapshotGrowth: 0.5, largeSnapshots: 0 });

/** The same plan, and somebody looks at every start if the log is still the one that was written (D97). */
export const chained = (plan: SimPlan): SimPlan => ({ ...plan, sealEvery: 3 });

/** The part of a plan that is not a step. */
export function showSettings({ durability: d, snapshotEvery, snapshotGrowth }: SimPlan): string {
  return `durability ${d.kind === "batch" ? `batch:${d.every}` : d.kind}, ${snapshotEvery === undefined ? "no periodic snapshots" : `a snapshot ${snapshotGrowth === undefined ? "" : "or a mark "}every ${snapshotEvery} event(s)`}`;
}

export function showStep(s: SimStep): string {
  switch (s.kind) {
    case "submit":
      return `submit ${JSON.stringify(s.command)}`;
    case "snapshot":
      return "snapshot";
    case "crash":
      return `power cut (unsynced tail kept: ${s.keep})`;
    case "failFsync":
      return `make fsync number ${s.nth} from now fail`;
    case "flip":
      return `flip bit ${s.bit} at ${s.at} of the ${s.target === "log" ? "log" : `snapshot number ${s.file}`}`;
    case "restart":
      return "restart";
    default:
      return assertNever(s);
  }
}
