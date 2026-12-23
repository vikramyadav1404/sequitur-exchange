// The Crash test page's link to the simulator (src/sim, D48): it runs the same plans on the same code as
// `npm run sim`, and keeps a copy of the simulated disk after every step so the page can show it.

import type { BookSnapshot } from "../../../src/domain/book.js";
import { scanLog } from "../../../src/log/eventLog.js";
import { replayEvents, stateHash } from "../../../src/replay/replay.js";
import { BrokenDisk, UNDOABLE, type Undoable } from "../../../src/sim/brokenDisk.js";
import { planFor, type SimPlan, type SimStep } from "../../../src/sim/plan.js";
import { shrinkAlike } from "../../../src/sim/shrink.js";
import { SimFileSystem } from "../../../src/sim/simFs.js";
import { DIR, simulate, type SimResult } from "../../../src/sim/simulator.js";
import { joinPath, type MemoryFileSystem } from "../../../src/storage/fs.js";
import { CUT_PREFIX, DamagedLogError, LOG_NAME, recover, type Recovered } from "../../../src/storage/recovery.js";
import { decodeSnapshot, snapshotSeq } from "../../../src/storage/snapshot.js";
import { describeCommand } from "./session.js";

export const STEPS = 60;

export type Undo = Undoable | "none";

/** The seed to start with. With an undone fix it breaks a promise (test/sim/brokenDisk.test.ts). */
export const exampleSeed = (undo: Undo): number => (undo === "none" ? 64 : UNDOABLE[undo].seed); // 64 has every kind of fault

export type Frame = {
  readonly step: SimStep | undefined; // undefined: the restart and check at the end of every run
  readonly notes: readonly string[];
  readonly disk: MemoryFileSystem; // a copy, as it was after the step
};
export type CrashRun = SimResult & { readonly plan: SimPlan; readonly frames: readonly Frame[] };

const diskFor = (undo: Undo): SimFileSystem => (undo === "none" ? new SimFileSystem() : new BrokenDisk(undo));

export function runPlan(plan: SimPlan, undo: Undo): CrashRun {
  const disk = diskFor(undo);
  const frames: Frame[] = [];
  let notes: string[] | undefined;
  const finishStep = () => {
    if (notes !== undefined) frames.push({ step: plan.steps[frames.length], notes, disk: disk.copy() });
  };
  const result = simulate(
    plan,
    (line) => {
      if (line.startsWith("        ")) {
        notes?.push(line.trim().replace(/([0-9a-f]{10})[0-9a-f]{54}/g, "$1...")); // hashes: the start is enough here
      } else {
        finishStep(); // a new step begins
        notes = [];
      }
    },
    disk,
  );
  finishStep();
  return { ...result, plan, frames };
}

export const trySeed = (seed: number, undo: Undo): SimResult => simulate(planFor(seed, STEPS), undefined, diskFor(undo));

/** Drop steps from a failing plan as long as it still fails in the same way. */
export const shorten = (plan: SimPlan, undo: Undo): SimPlan => shrinkAlike(plan, (p) => simulate(p, undefined, diskFor(undo)));

export function describeStep(step: SimStep | undefined): string {
  if (step === undefined) return "Restart and check";
  switch (step.kind) {
    case "submit":
      return describeCommand(step.command);
    case "snapshot":
      return "Write a snapshot";
    case "crash":
      return "Power cut";
    case "failFsync":
      return step.nth === 1 ? "The next fsync will fail" : `Fsync number ${step.nth} from now will fail`;
    case "flip":
      return step.target === "log" ? "Flip one bit in the log" : "Flip one bit in a snapshot";
    case "restart":
      return "Kill the process and restart";
  }
}

// ---------- the disk after a step ----------

/** synced: survives a power cut. cached: only in the operating system's cache. damaged: refused by recovery, and so is everything after it. */
export type RecordState = "synced" | "cached" | "damaged" | "after";
/** other: recovery would use it, but it holds the state of events that are not the ones in the log (B4). */
export type SnapshotFile = { readonly seq: number; readonly state: "usable" | "other" | "ahead" | "damaged" | "stale" };
/** A file with what recovery has cut off the log (D63). */
export type CutFile = { readonly name: string; readonly characters: number };

const readLog = (disk: MemoryFileSystem): string => disk.read(joinPath(DIR, LOG_NAME)) ?? "";

export function lookAt(disk: MemoryFileSystem): { records: RecordState[]; snapshots: SnapshotFile[]; cuts: CutFile[] } {
  const text = readLog(disk);
  const { events } = scanLog(text);
  const good = events.length;
  const afterCut = disk.copy();
  afterCut.crash();
  const synced = readLog(afterCut).split("\n").length - 1;
  const count = text.split("\n").filter((l) => l !== "").length;
  const records = Array.from({ length: count }, (_, i): RecordState => (i > good ? "after" : i === good ? "damaged" : i < synced ? "synced" : "cached"));
  const snapshots = disk.list(DIR).flatMap((name): SnapshotFile[] => {
    const [, file, aside] = /^(snap-\d+\.json)((?:\.\d+)?\.stale)?$/.exec(name) ?? [];
    if (file === undefined) return [];
    const seq = snapshotSeq(file);
    if (aside !== undefined) return [{ seq, state: "stale" }];
    const content = decodeSnapshot(disk.read(joinPath(DIR, name)) ?? "");
    if (!content.ok) return [{ seq, state: "damaged" }];
    if (seq > good) return [{ seq, state: "ahead" }];
    return [{ seq, state: stateHash(content.value) === stateHash(replayEvents(events, { until: seq }).state) ? "usable" : "other" }];
  });
  const cuts = disk.list(DIR).filter((name) => name.startsWith(CUT_PREFIX) && !name.endsWith(".tmp"));
  return { records, snapshots, cuts: cuts.map((name) => ({ name, characters: (disk.read(joinPath(DIR, name)) ?? "").length })) };
}

/** What the real recovery code would bring back from this disk now, and what the log on it says. */
export type Recovery = {
  readonly refused: boolean; // the log is damaged, so it only starts if somebody accepts the loss (D63); the rest is what comes then
  readonly events: number;
  readonly snapshot: number | undefined; // the event count of the snapshot it starts from
  readonly replayed: number;
  readonly same: boolean; // the recovered state has the hash of a replay of the whole log
  readonly got: string;
  readonly want: string;
};

export function ifRestarted(disk: MemoryFileSystem, powerCut: boolean): Recovery {
  const copy = disk.copy();
  if (powerCut) copy.crash();
  let refused = false;
  let r: Recovered;
  try {
    r = recover(copy, DIR);
  } catch (e) {
    if (!(e instanceof DamagedLogError)) throw e;
    refused = true;
    r = recover(copy, DIR, { acceptLoss: true });
  }
  const log = replayEvents(r.events).state;
  return {
    refused,
    events: r.events.length,
    snapshot: r.from === "empty" ? undefined : snapshotSeq(r.from),
    replayed: r.replayed,
    same: stateHash(r.state) === stateHash(log),
    got: showBook(r.state.book.snapshot()),
    want: showBook(log.book.snapshot()),
  };
}

function showBook({ asks, bids }: BookSnapshot): string {
  const side = (name: string, levels: BookSnapshot["asks"]) => levels.flatMap((l) => l.orders.map((o) => `${name} ${o.qty} @ ${l.price} · #${o.orderId}`));
  const all = [...side("Sell", asks), ...side("Buy", bids)];
  return all.length === 0 ? "an empty book" : all.length <= 3 ? all.join(", ") : `${all.slice(0, 2).join(", ")} and ${all.length - 2} more`;
}
