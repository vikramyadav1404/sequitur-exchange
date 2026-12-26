// DETERMINISTIC SIMULATION (D48): runs a plan against the real DurableExchange on a simulated disk and
// checks every answer against an oracle, a plain in-memory engine that is fed the same events.
//
// What is checked:
// - while the exchange runs, every event and every output equals the oracle's, and so does the state;
// - a log in which a record was damaged that was complete before is refused, and then no file is changed; every other log
//   is opened (D63);
// - after every restart (if the log was refused, with the loss accepted) the recovered state is the oracle's state after the
//   first k events, the log holds exactly those k records, and k is as large as the disk allows (no good record is dropped);
// - what a restart cuts off the log is in a file next to it, and a power cut can't take it away;
// - k is never less than promised: no acknowledged event is lost with per-event, at most the last N-1
//   with batch:N, and none under any policy when only the process died;
// - after a power cut no snapshot and no mark is ahead of the log;
// - a failed fsync stops the exchange, and it stays stopped until a restart.
// An exception that the simulator did not cause is a failure too.

import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import { DurableExchange } from "../exchange/durableExchange.js";
import { encodeEvent } from "../log/eventLog.js";
import { replayEvents, stateHash } from "../replay/replay.js";
import { joinPath } from "../storage/fs.js";
import { CHAIN_NAME, readHeads } from "../storage/chain.js";
import { CUT_PREFIX, DamagedLogError, LOG_NAME } from "../storage/recovery.js";
import { eventsOf, listMarks, listSnapshots, snapshotName } from "../storage/snapshot.js";
import { assertNever, type EngineCommand, type SeqNo, type SequencedEvent } from "../domain/types.js";
import { showStep, type SimPlan, type SimStep } from "./plan.js";
import { SimFileSystem } from "./simFs.js";

/** Where the exchange keeps its files on the simulated disk. */
export const DIR = "sim";
const LOG = joinPath(DIR, LOG_NAME);

/** What happened in a run: shows that the faults really occur. */
export type SimStats = Readonly<typeof NO_STATS>;
export const NO_STATS = {
  events: 0, // acknowledged
  snapshots: 0, // written by a snapshot step
  powerCuts: 0,
  fsyncFailures: 0,
  bitFlips: 0,
  recoveries: 0,
  fromSnapshot: 0, // recoveries that started from a snapshot
  lost: 0, // events a restart did not bring back, all of them allowed
};

export const addStats = (a: SimStats, b: SimStats): SimStats => ({
  events: a.events + b.events,
  snapshots: a.snapshots + b.snapshots,
  powerCuts: a.powerCuts + b.powerCuts,
  fsyncFailures: a.fsyncFailures + b.fsyncFailures,
  bitFlips: a.bitFlips + b.bitFlips,
  recoveries: a.recoveries + b.recoveries,
  fromSnapshot: a.fromSnapshot + b.fromSnapshot,
  lost: a.lost + b.lost,
});

export const showStats = (s: SimStats): string =>
  `${s.events} events, ${s.powerCuts} power cuts, ${s.fsyncFailures} failed fsyncs, ${s.bitFlips} flipped bits, ` +
  `${s.recoveries} recoveries (${s.fromSnapshot} from a snapshot), ${s.lost} events lost where the policy or a flipped bit allows it`;

/** `step` counts from 1; one more than the number of steps means the check at the end. */
export type SimFailure = { readonly step: number; readonly reason: string };
export type SimResult = { readonly failure: SimFailure | undefined; readonly stats: SimStats };

/** The exchange broke a promise. */
class Violation extends Error {}

/**
 * Run a plan. `trace` gets the run line by line. `disk` is an empty disk to run on: give one to look at it from
 * `trace`, or to try a disk that behaves differently. Never throws: every problem is a failure in the result.
 */
export function simulate(plan: SimPlan, trace: (line: string) => void = () => {}, disk = new SimFileSystem()): SimResult {
  const run = new Run(plan, disk, (note) => trace(`        ${note}`));
  let step = 0;
  try {
    for (const s of plan.steps) {
      step++;
      trace(`${String(step).padStart(6)}  ${showStep(s)}`);
      run.take(s);
    }
    step++;
    trace("   end  restart and check");
    run.finish();
    return { failure: undefined, stats: run.stats };
  } catch (e) {
    const reason = e instanceof Violation ? e.message : `unexpected error: ${e instanceof Error ? e.message : String(e)}`;
    trace(`        VIOLATION: ${reason}`);
    return { failure: { step, reason }, stats: run.stats };
  }
}

class Run {
  readonly stats = { ...NO_STATS };
  private exchange: DurableExchange | undefined; // undefined = down
  private now = 0; // the clock: the number of the current step

  private oracle: EngineState = initialState();
  /** Every event that may be in the log: the acknowledged ones, then at most one whose submit failed. */
  private events: SequencedEvent[] = [];
  private records: string[] = []; // the log text of each of those events
  private acknowledged = 0;
  private flushed = 0; // how many events the last snapshot or restart made durable, whatever the policy
  private promised = 0; // while down: the least number of events the next recovery must bring back
  private damagedFrom = Infinity; // index of the first log record hit by a bit flip since the last recovery

  constructor(
    private readonly plan: SimPlan,
    private readonly fs: SimFileSystem,
    private readonly note: (text: string) => void,
  ) {}

  take(step: SimStep): void {
    this.now++;
    switch (step.kind) {
      case "submit":
        return this.submit(step.command);
      case "snapshot":
        return this.snapshot();
      case "crash":
        return this.powerCut(step.keep);
      case "failFsync":
        return this.fs.failFsync(step.nth);
      case "flip":
        return this.flip(step);
      case "restart":
        return this.restart();
      default:
        return assertNever(step);
    }
  }

  /** Every run ends with a restart, so whatever the last steps did is checked too. */
  finish(): void {
    this.restart();
    if (this.exchange === undefined) this.restart(); // the first try can hit an fsync that was set to fail
  }

  // ---------- steps ----------

  private submit(command: EngineCommand): void {
    const exchange = this.running();
    if (exchange === undefined) return;
    const event: SequencedEvent = { seq: (this.acknowledged + 1) as SeqNo, ts: this.now, command };
    this.events.push(event);
    this.records.push(`${encodeEvent(event)}\n`);
    const got = this.attempt(() => exchange.submit(command));
    if (got === undefined) return this.checkStopped(exchange);

    const want = stepInPlace(this.oracle, event);
    this.oracle = want.state;
    if (encodeEvent(got.event) !== encodeEvent(event)) throw new Violation(`acknowledged ${encodeEvent(got.event)} instead of ${encodeEvent(event)}`);
    if (JSON.stringify(got.outputs) !== JSON.stringify(want.outputs)) {
      throw new Violation(`seq ${event.seq}: outputs ${JSON.stringify(got.outputs)}, the oracle says ${JSON.stringify(want.outputs)}`);
    }
    this.acknowledged++;
    this.stats.events++;
    const every = this.plan.snapshotEvery;
    if (every !== undefined && this.acknowledged % every === 0) this.flushed = this.acknowledged;
    this.note(`seq ${event.seq}: ${want.outputs.map((o) => o.type).join(", ") || "no output"}`);
  }

  private snapshot(): void {
    const exchange = this.running();
    if (exchange === undefined) return;
    const name = this.attempt(() => exchange.snapshot());
    if (name === undefined) return this.checkStopped(exchange);
    if (name !== snapshotName(this.acknowledged)) throw new Violation(`wrote ${name} after ${this.acknowledged} events`);
    this.flushed = this.acknowledged;
    this.stats.snapshots++;
    this.note(`wrote ${name}`);
  }

  private powerCut(keep: "none" | "all" | number): void {
    this.kill();
    this.fs.crash((_path, unsynced) => (keep === "none" ? 0 : keep === "all" ? unsynced : keep % (unsynced + 1)));
    this.stats.powerCuts++;
    this.promised = Math.min(this.promised, this.survivesPowerCut());
    const good = this.goodRecords();
    this.note(`${good} of ${this.records.length} records are on the disk`);
    const ahead = this.ahead(good);
    if (ahead !== undefined && this.damagedFrom === Infinity) throw new Violation(`${ahead} is ahead of the log, which holds ${good} records`);
  }

  private flip(step: Extract<SimStep, { kind: "flip" }>): void {
    const snapshots = listSnapshots(this.fs, DIR);
    const name = step.target === "log" ? LOG_NAME : snapshots[step.file % Math.max(1, snapshots.length)];
    const text = this.fs.read(joinPath(DIR, name ?? "")) ?? "";
    if (name === undefined || text === "") return this.note("nothing to flip yet");
    const at = step.at % text.length;
    this.fs.corrupt(joinPath(DIR, name), at, String.fromCharCode(text.charCodeAt(at) ^ (1 << step.bit)));
    this.stats.bitFlips++;
    this.note(`${name}: flipped a bit of char ${at}`);
    if (step.target === "log") this.damagedFrom = Math.min(this.damagedFrom, this.recordAt(at));
  }

  private restart(): void {
    this.kill();
    const good = this.goodRecords();
    const promised = Math.min(this.promised, this.damagedFrom);
    if (good < promised) throw new Violation(`lost acknowledged events: ${promised} had to survive, the log holds ${good}`);

    const log = this.fs.read(LOG) ?? "";
    const exchange = this.start(this.isDamaged(good));
    if (exchange === undefined) return this.checkKept(log); // still down

    const { state, from, logProblem, skippedSnapshots } = exchange.recovered;
    const k = state.lastSeq;
    this.note(`recovered ${k} of ${this.records.length} events, from ${from}${logProblem === undefined ? "" : `, log cut: ${logProblem}`}`);
    for (const s of skippedSnapshots) this.note(`skipped ${s}`);
    if (k !== good) throw new Violation(`recovered ${k} events, but the log holds ${good} good records`);
    if (this.fs.read(LOG) !== this.records.slice(0, k).join("")) throw new Violation(`the log after recovery is not exactly records 1 to ${k}`);
    this.checkKept(log);
    this.stats.recoveries++;
    if (from !== "empty") this.stats.fromSnapshot++;
    this.stats.lost += this.records.length - k;

    this.events.length = k;
    this.records.length = k;
    this.oracle = replayEvents(this.events).state;
    this.exchange = exchange;
    this.compareState(exchange);
    this.acknowledged = k; // the exchange now answers with this state, so all of it counts as acknowledged
    this.flushed = k; // and recovery has made it durable (D49)
    this.damagedFrom = Infinity;
  }

  /** Open the exchange. A damaged log has to be refused; then somebody accepts the loss. Undefined if an fsync failed. */
  private start(damaged: boolean): DurableExchange | undefined {
    const { durability, snapshotEvery, snapshotGrowth, largeSnapshots, sealEvery } = this.plan;
    const open = (acceptLoss: boolean) =>
      this.attempt(() => DurableExchange.open(this.fs, DIR, { now: () => this.now }, { durability, snapshotEvery, snapshotGrowth, largeSnapshots, acceptLoss, chain: sealEvery !== undefined, sealEvery }));
    const files = () => JSON.stringify(this.fs.list(DIR).map((name) => [name, this.fs.read(joinPath(DIR, name))]));
    const before = files();
    try {
      const exchange = open(false);
      if (damaged) throw new Violation("the log is damaged, but the exchange did not refuse it");
      return exchange;
    } catch (e) {
      if (!(e instanceof DamagedLogError)) throw e;
      if (this.damagedFrom === Infinity) throw new Violation(`the exchange refused a log that nothing has damaged: ${e.message}`);
      if (files() !== before) throw new Violation("the exchange refused the log, but changed a file");
      this.note(`refused: ${e.message.split("\n")[0]} The loss is accepted.`);
    }
    return open(true);
  }

  /** What a start has cut off the log has to be in another file, and a power cut must not take it away. */
  private checkKept(before: string): void {
    const cut = before.slice((this.fs.read(LOG) ?? "").length);
    if (cut === "") return;
    const disk = this.fs.copy();
    disk.crash();
    const isKept = disk.list(DIR).some((name) => name.startsWith(CUT_PREFIX) && disk.read(joinPath(DIR, name)) === cut);
    if (!isKept) throw new Violation(`recovery cut ${cut.length} characters off the log and did not keep them`);
  }

  // ---------- helpers ----------

  /** The exchange, started if it is down. Undefined if the start failed (an fsync was set to fail). */
  private running(): DurableExchange | undefined {
    if (this.exchange === undefined) this.restart();
    return this.exchange;
  }

  /** The process dies. What it wrote is still in the operating system's cache, so nothing is lost yet. */
  private kill(): void {
    if (this.exchange === undefined) return;
    this.compareState(this.exchange);
    this.exchange = undefined;
    this.promised = this.acknowledged;
  }

  /** Do something that may hit the fsync that was set to fail; undefined if it did. */
  private attempt<T>(work: () => T): T | undefined {
    let result: T;
    try {
      result = work();
    } catch (e) {
      if (!this.fs.takeFailure()) throw e; // not our doing
      this.stats.fsyncFailures++;
      this.note("fsync failed: the exchange is down");
      return undefined;
    }
    if (this.fs.takeFailure()) throw new Violation("an fsync failed but the exchange carried on");
    return result;
  }

  /** After a failed fsync the exchange is dead: one more command must be refused and leave no trace in the log. */
  private checkStopped(exchange: DurableExchange): void {
    this.exchange = undefined;
    this.promised = this.acknowledged;
    const log = this.fs.read(LOG);
    let accepted = true;
    try {
      exchange.submit({ type: "ConfigSet", config: {} });
    } catch {
      accepted = false;
    }
    if (accepted || this.fs.read(LOG) !== log) throw new Violation("the exchange accepted a command after a failed fsync");
  }

  /** How many acknowledged events the durability policy protects from a power cut (D39). */
  private survivesPowerCut(): number {
    const d = this.plan.durability;
    switch (d.kind) {
      case "per-event":
      case "group":
        return this.acknowledged;
      case "batch":
        return Math.max(this.flushed, this.acknowledged - (d.every - 1));
      case "none":
        return this.flushed;
      default:
        return assertNever(d);
    }
  }

  /** How many records at the start of the log file are complete and unchanged. Knows nothing about checksums. */
  private goodRecords(): number {
    const text = this.fs.read(LOG) ?? "";
    let pos = 0;
    let n = 0;
    for (const record of this.records) {
      if (!text.startsWith(record, pos)) break;
      pos += record.length;
      n++;
    }
    return n;
  }

  /**
   * Is something wrong behind the good records that no crash can leave there? There is a snapshot or a mark ahead of them, or the next
   * record has its full length but another text. (If its newline is damaged and its text, too, it can't be told from a write
   * that was not finished, so then either answer is right.)
   */
  private isDamaged(good: number): boolean {
    if (this.ahead(good) !== undefined) return true;
    const record = this.records[good];
    if (record === undefined) return false;
    const end = record.length - 1;
    const rest = (this.fs.read(LOG) ?? "").slice(this.records.slice(0, good).join("").length);
    return rest.length > end && (rest[end] === "\n" || rest.startsWith(record.slice(0, end)));
  }

  /** A snapshot or a mark that tells of more than `good` events, or a head of the chain. */
  private ahead(good: number): string | undefined {
    if (readHeads(this.fs, DIR)?.heads.some((h) => h.seq > good) === true) return CHAIN_NAME;
    return [...listSnapshots(this.fs, DIR), ...listMarks(this.fs, DIR)].find((name) => eventsOf(name) > good);
  }

  /** Index of the record that holds character `at` of the log (the log never holds more than the records). */
  private recordAt(at: number): number {
    let end = 0;
    return this.records.findIndex((record) => (end += record.length) > at);
  }

  /** The whole state, also the parts of the book that the state hash leaves out (D40). */
  private compareState(exchange: DurableExchange): void {
    const got = exchange.current();
    const want = this.oracle;
    const parts: readonly (readonly [string, unknown, unknown])[] = [
      ["state hash", stateHash(got), stateHash(want)],
      ["order owners", got.book.ownerList(), want.book.ownerList()],
      ["filled quantities", got.book.filledList(), want.book.filledList()],
    ];
    for (const [name, g, w] of parts) {
      if (JSON.stringify(g) !== JSON.stringify(w)) throw new Violation(`${name} at seq ${got.lastSeq} differs from the oracle: ${JSON.stringify(g)}, expected ${JSON.stringify(w)}`);
    }
  }
}
