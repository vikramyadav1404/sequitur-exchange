// CRASH RECOVERY (D41, D49, D63, D66): latest valid snapshot + replay of the log suffix.
//
// 1. Take the newest snapshot that can be read.
// 2. Go through the log once, piece by piece, and find its longest valid prefix (stop at a torn, corrupt or out-of-sequence
//    record). At the event of the snapshot it shows if both belong together: the snapshot names the checksum over all records
//    up to there. From there on the engine follows. Nothing here ever holds more of the log than one piece of it.
//    If they do not, there is a second round with the newest older one that fits, or from the first event.
//    A snapshot from an older version does not say to which log it belongs. Then the log has to give the same state.
// 3. Look at what comes after the prefix. A crash can leave one write there that was not finished (src/storage/logEnd.ts). It is
//    copied to a file of its own and then cut off, so that new appends continue from a clean end.
//    Anything else is damage: records that were complete once, and maybe confirmed. So is a snapshot or a mark (D69) that is
//    ahead of the log, because the log is always flushed first. Then recovery throws DamagedLogError and changes no file. Only somebody
//    who runs the market can decide to go on without these events (`acceptLoss`); what is cut off then is kept, too.
// 4. fsync the log: some of what was just read may only be in the operating system's cache.
// 5. After an accepted loss, set aside every snapshot and mark beyond the prefix. The log will now grow along another history, and
//    once it is long enough such a snapshot would look usable again.
//    The heads of `log.chain` beyond it go the same way (src/storage/chain.ts, D97).
// So recovery never invents events and never destroys what it read: the result is always the state after some prefix of the
// records in the log, all of it is durable, and nothing is left out without a word. A failed fsync is thrown (D39).
// 6. Versions before D70 refused some orders that the position limit allows, so the same log can give another state there. Where
//    that is possible, a snapshot only counts if the log still gives its state. If not, recovery refuses (OtherRulesError). A
//    snapshot that says that it was made by the same rules needs no such comparison (D73). The same for markets with so many lots
//    that older versions have rounded something (D74).
// Three more things are refused, and no file is changed: a log that is not the one that `log.chain` tells of (ChangedLogError, D97); a record with the right checksum that this version can't read, because a
// newer version has written it (UnknownRecordError, D59), and a good record that the engine can't handle (EngineError, D66).

import { initialState, stepAndCompare, type EngineState } from "../engine/engine.js";
import { EMPTY_LOG, GrowingEnd, LogScan, type LogEnd } from "../log/eventLog.js";
import type { QuickRecord } from "../log/quickRecord.js";
import { LARGEST_POSITION } from "../risk/riskGate.js";
import type { OrderId, Output, ParticipantId, RiskConfig, SequencedEvent } from "../domain/types.js";
import { Chain, CHAIN_NAME, ChangedLogError, compare, readHeads, shorten, type Compared, type Head } from "./chain.js";
import { joinPath, writeWhole, type FileSystem, type OpenFile } from "./fs.js";
import { canBeUnfinished, goodRecordsBehind } from "./logEnd.js";
import type { SavedState } from "./largeSnapshot.js";
import { checksum, eachLine, isText, readRecords, sameBytes, textOf, type RecordReader } from "./logFile.js";
import { eventsOf, listMarks, listSnapshots, readSnapshot, sameState, snapshotSeq } from "./snapshot.js";

export const LOG_NAME = "log.ndjson";
/** The name of a file with what was cut off the log begins with this; then comes the number of the first record in it. */
export const CUT_PREFIX = "log.cut-";
/** At the end of the name of a snapshot that is beyond the log. `listSnapshots` does not list such files. */
export const STALE_SUFFIX = ".stale";

export type RecoverOptions = {
  /** The market is damaged, and somebody has decided to go on without the events that are lost. */
  readonly acceptLoss?: boolean;
  /** Gets every good event of the log once, in order, with its line. */
  readonly each?: (event: SequencedEvent, line: string) => void;
  /**
   * The same without making an event and a text for every record: called whenever the log is read from its first record, and what it
   * returns gets all of them. Only what the last call has returned has seen the log that counts. `ownerOf` knows the owner of an order
   * that was accepted before this record, and maybe of later ones.
   */
  readonly follow?: (ownerOf: (id: OrderId) => ParticipantId | undefined) => RecordReader;
  /** Gets what the engine answers to every event that it goes through again, which are the ones after the snapshot. Some may come twice. */
  readonly answered?: (event: SequencedEvent, outputs: readonly Output[]) => void;
  /** Go on with `log.chain`, or begin one (D97). If there is one, the log is always compared with it. */
  readonly chain?: boolean;
};

export type Recovered = {
  readonly state: EngineState; // after the last good event, so its lastSeq says how many there are
  /** All of them, read from the log again. For short logs: in memory they need several times the size of the file. */
  readonly events: readonly SequencedEvent[];
  readonly logEnd: LogEnd; // where the next record goes
  readonly from: string; // "empty" or the snapshot file used
  readonly replayed: number; // events replayed on top of the snapshot
  readonly truncatedChars: number; // how much of the log file was cut off (in bytes; a record has one for each character)
  readonly keptIn: string | undefined; // the file that has what was cut off
  readonly logProblem: string | undefined; // why the log scan stopped early
  readonly skippedSnapshots: readonly string[]; // snapshot files that were not usable, with the reason
  readonly decidedAnew: DecidedAnew;
  /** Whether older versions may give other answers for this log. Has seen all of its events. */
  readonly watch: RulesWatch;
  /** Was the whole log replayed to find out that the answers in a snapshot are still right? A new snapshot saves the next start that. */
  readonly compared: boolean;
  /** Ready to go on after the last good event. Undefined if there is none and nobody wants one. */
  readonly chain: Chain | undefined;
};

/** Orders among the replayed events that older versions answer differently (D70, D74): how many, and the events of the first ones. */
export type DecidedAnew = { readonly count: number; readonly first: readonly number[] };
const SHOWN = 5;

/** The market was run by a version that gave other answers than this one (D70, D74). Nothing was changed. */
export class OtherRulesError extends Error {}

/** The log holds a record that is not damaged but that this version does not know. Nothing was changed. */
export class UnknownRecordError extends Error {}

/** Something that was complete once is damaged or gone. Nothing was changed. */
export class DamagedLogError extends Error {}

/** The engine can't handle a good record: a mistake in this program. Nothing was changed. */
export class EngineError extends Error {}

/** The steps are above. On a real disk the caller has to hold the lock of the market (src/server/lock.ts, D64). */
export function recover(fs: FileSystem, dir: string, { acceptLoss = false, each, follow: reader, answered, chain: wantsChain = false }: RecoverOptions = {}): Recovered {
  const logPath = joinPath(dir, LOG_NAME);
  const snapshots = listSnapshots(fs, dir);
  const why = new Map<string, string>(); // why a snapshot can't be used
  /** The first of these snapshots that can be read and that `fits`. */
  const choose = (names: readonly string[], fits: (s: SavedState) => boolean = () => true): Start | undefined => {
    for (const name of names) {
      const r = readSnapshot(fs, joinPath(dir, name));
      if (!r.ok) why.set(name, r.error);
      else if (r.value.state.lastSeq !== snapshotSeq(name)) why.set(name, `holds lastSeq ${r.value.state.lastSeq}`);
      else if (!fits(r.value)) why.set(name, OTHER_LOG);
      else return { name, ...r.value };
    }
    return undefined;
  };

  /** The checksum over all records up to the event of each snapshot. */
  const sums = new Map(snapshots.map((name) => [snapshotSeq(name), EMPTY_LOG.sum]));
  let start = choose(snapshots);
  const first = follow(fs, logPath, start, { quickly: true, each, reader, sums, answered });
  const { watch } = first;
  const { scan, size, logEnd } = first;
  const good = scan.count;
  if (scan.unknownRecord) {
    throw new UnknownRecordError(
      `${logPath}, ${scan.stop}. The checksum of this record is right, so it is not damaged: a newer version of this program has written it. No file was changed.`,
    );
  }
  const rest = (size ?? 0) - scan.validLength;
  const ahead = [...snapshots, ...listMarks(fs, dir)].filter((name) => eventsOf(name) > good).sort((a, b) => eventsOf(b) - eventsOf(a));
  const heads = readHeads(fs, dir)?.heads;
  const { hash, wrong, ahead: beyond } = heads === undefined && !wantsChain ? NO_CHAIN : compare(fs, logPath, scan.validLength, good, heads ?? []);
  // This comes first: an event that was taken out makes the log shorter, too, and that is no loss that somebody could accept.
  const closed = heads?.at(-1);
  if (wrong !== undefined || (closed?.end === true && scan.validLength > closed.bytes)) throw new ChangedLogError(describeChange(dir, good, wrong, closed));
  if (!acceptLoss && (ahead.length > 0 || beyond !== undefined || !(rest === 0 || fs.reading(logPath, (file) => canBeUnfinished(file, scan.validLength))))) {
    throw new DamagedLogError(describeDamage(fs, dir, size === undefined ? undefined : scan, ahead, beyond));
  }

  let last = first;
  if (first.state === undefined && first.failure === undefined) {
    // The snapshot is ahead of the log, or it was made from another one. By now it is known which of the older ones fit.
    const tried = start as Start;
    why.set(tried.name, OTHER_LOG);
    const older = snapshots.filter((name) => snapshotSeq(name) <= good && snapshotSeq(name) < tried.state.lastSeq);
    start = choose(older, (s) => s.log === undefined || s.log === sums.get(s.state.lastSeq));
    last = follow(fs, logPath, start, { reader, answered });
    if (last.logEnd.sum !== logEnd.sum) throw new Error(`${logPath} was changed while it was read: another program is writing to it.`);
  }
  const compared = start?.log !== undefined && last.from === start.name && (start.rules ?? 0) < watch.needed(start.state.lastSeq);
  if (compared) {
    // The snapshot has the answers that the traders got. Does the engine still give them? (Its book has gone on: read it again.)
    const { name } = start as Start;
    start = choose([name]) ?? fail(`${name} can't be read any more`);
    last = follow(fs, logPath, { ...start, log: undefined }, { reader, answered });
  }
  if (last.failure !== undefined) throw last.failure;
  const anew = last.decidedAnew.first[0];
  if (start !== undefined && last.from === "empty" && (compared || (anew !== undefined && anew <= start.state.lastSeq))) {
    throw new OtherRulesError(describeOtherRules(dir, start.name, anew));
  }
  const { state, from } = last as { state: EngineState; from: string };
  if (start !== undefined && from === "empty") why.set(start.name, "the log next to it gives another state");

  let keptIn: string | undefined;
  if (rest > 0) {
    const end = () => fs.reading(logPath, (file) => (file.size === size ? checksum(file, scan.validLength) : undefined));
    const before = end();
    keptIn = keepEnd(fs, dir, scan.validLength, good + 1);
    if (before === undefined || end() !== before) throw new Error(`${logPath} was changed while it was read: another program is writing to it. It was not cut.`);
    fs.truncate(logPath, scan.validLength);
  }
  if (size !== undefined) fs.fsync(logPath);
  if (beyond !== undefined) shorten(fs, dir, scan.validLength, freeName(fs, dir, CHAIN_NAME, STALE_SUFFIX));

  for (const name of ahead) fs.rename(joinPath(dir, name), joinPath(dir, freeName(fs, dir, name, STALE_SUFFIX))); // kept, but never read again
  // The new names, and the log's own name (its creator may have died before this), must survive a crash.
  if (size !== undefined || ahead.length > 0) fs.fsyncDir(dir);

  return {
    state,
    get events() {
      return firstEvents(fs, logPath, good);
    },
    logEnd,
    from,
    replayed: from === "empty" ? good : good - (start as Start).state.lastSeq,
    truncatedChars: rest,
    keptIn,
    logProblem: scan.stop,
    decidedAnew: last.decidedAnew,
    watch,
    compared,
    chain: hash === undefined ? undefined : new Chain(fs, dir, hash, good, scan.validLength),
    skippedSnapshots: [
      ...ahead.map((name) => `${name}: lastSeq ${eventsOf(name)} is beyond the log (${good} events)`),
      ...snapshots.flatMap((name) => (ahead.includes(name) || !why.has(name) ? [] : [`${name}: ${why.get(name)}`])),
    ],
  };
}

function fail(message: string): never {
  throw new Error(message);
}

const NO_CHAIN = { hash: undefined, wrong: undefined, ahead: undefined };
const OTHER_LOG = "it was made from another log than the one next to it";

/** A snapshot to begin with. */
type Start = SavedState & { readonly name: string };

type Followed = {
  readonly scan: LogScan;
  readonly size: number | undefined; // of the file; undefined if there is none
  readonly logEnd: LogEnd;
  /** After the last good event. Undefined if `start` was of no use, or if the engine failed. */
  readonly state: EngineState | undefined;
  readonly from: string;
  readonly failure: EngineError | undefined;
  readonly decidedAnew: DecidedAnew;
  readonly watch: RulesWatch;
};

/** The part of the log that a snapshot stands for: so many records, and the end of the last one. */
type Known = { readonly count: number; readonly end: GrowingEnd };

/**
 * Read the records that are in the snapshot already (D78). All of them are read, and each one is checked against its checksum, as
 * everywhere. Together they have to give the checksum that the snapshot names: then they are the ones that it was made from, and those
 * were read in full and went through the engine at that time. So the engine does not have to see them again, and neither has the
 * reader of their fields. Undefined if anything is not as it should be: then all of the log is read in full, and that says what is wrong.
 */
function upTo(file: OpenFile, start: Start, watch: RulesWatch, more: RecordReader | undefined): Known | undefined {
  const { lastSeq } = start.state;
  const end = new GrowingEnd();
  const quick = (r: QuickRecord, bytes: Uint8Array, length: number): void => {
    end.add(length, r.crc);
    watch.lotsOf(r.seq, r.qty);
    more?.quick(r, bytes, length);
  };
  const event = (e: SequencedEvent, line: string): void => {
    end.addLine(line);
    watch.see(e);
    more?.event(e, line);
  };
  const { count } = readRecords(file, { quick, event }, undefined, lastSeq);
  return count === lastSeq && end.end().sum === start.log ? { count, end } : undefined;
}

type FollowOptions = {
  /** Do not parse again what the snapshot stands for. Not together with `each`, which wants every event. */
  readonly quickly?: boolean;
  readonly each?: RecoverOptions["each"] | undefined;
  readonly reader?: RecoverOptions["follow"] | undefined;
  readonly answered?: RecoverOptions["answered"] | undefined;
  /** Gets the checksum over all records so far for every event that is a key in it. */
  readonly sums?: Map<number, string>;
};

/** Go through the log, and let the engine follow: from `start` on if that belongs to this log, or from the first event. */
function follow(fs: FileSystem, logPath: string, start: Start | undefined, { quickly = false, each, reader, sums, answered }: FollowOptions = {}): Followed {
  // If the snapshot names its log, the engine has to wait until the log has come to its event.
  let state = start?.log === undefined ? initialState() : undefined;
  let from = "empty";
  let logEnd = new GrowingEnd();
  let watch = new RulesWatch();
  let more: RecordReader | undefined;
  let failure: EngineError | undefined;
  const decidedAnew = { count: 0, first: [] as number[] };
  const arrive = (seq: number): void => {
    if (start?.state.lastSeq === seq) {
      const fits = start.log === undefined ? state !== undefined && sameState(state, start.state) : start.log === logEnd.end().sum;
      if (fits) [state, from] = [start.state, start.name];
    }
    if (sums?.has(seq) === true) sums.set(seq, logEnd.end().sum);
  };
  const step = (event: SequencedEvent): void => {
    if (state === undefined) return;
    try {
      const r = stepAndCompare(state, event);
      state = r.state;
      answered?.(event, r.outputs);
      if (r.decidedAnew && ++decidedAnew.count <= SHOWN) decidedAnew.first.push(event.seq);
    } catch (e) {
      // Read on: if the log is damaged as well, that has to be said first.
      failure = new EngineError(`${logPath}: the engine can't handle event ${event.seq}: ${String(e)}. The record is good, so this is a mistake in the program. No file was changed.`, { cause: e });
      state = undefined;
    }
  };
  const quick = (r: QuickRecord, bytes: Uint8Array, length: number): void => {
    logEnd.add(length, r.crc);
    const event = state === undefined && each === undefined ? undefined : r.event(bytes);
    if (event !== undefined) step(event);
    arrive(r.seq);
    watch.lotsOf(r.seq, r.qty);
    more?.quick(r, bytes, length);
    if (event !== undefined) each?.(event, textOf(bytes.subarray(r.from, r.to)));
  };
  const event = (e: SequencedEvent, line: string): void => {
    logEnd.addLine(line);
    step(e);
    arrive(e.seq);
    watch.see(e);
    more?.event(e, line);
    each?.(e, line);
  };
  const file = fs.reading(logPath, (f) => {
    let known: Known | undefined;
    if (quickly && each === undefined && start?.log !== undefined) {
      const { book } = start.state;
      more = reader?.((id) => book.ownerOf(id));
      known = upTo(f, start, watch, more);
      if (known === undefined) watch = new RulesWatch();
      else logEnd = known.end;
    }
    if (known === undefined) more = reader?.((id) => state?.book.ownerOf(id));
    arrive(known?.count ?? 0);
    return { scan: readRecords(f, { quick, event }, known && { count: known.count, length: known.end.length }), size: f.size };
  });
  if (file === undefined) {
    arrive(0);
    more = reader?.(() => undefined);
  }
  return { scan: file?.scan ?? new LogScan(() => {}), size: file?.size, logEnd: logEnd.end(), state, from, failure, decidedAnew, watch };
}

/** The first `count` events of a log. */
function firstEvents(fs: FileSystem, logPath: string, count: number): SequencedEvent[] {
  const events: SequencedEvent[] = [];
  const scan = new LogScan((event) => events.push(event));
  if (count > 0) fs.reading(logPath, (file) => eachLine(file, 0, (line) => scan.take(line) && events.length < count));
  return events;
}

/** Copy the end of the log to a file of its own, durably, before it is cut off. Returns the name of that file. */
function keepEnd(fs: FileSystem, dir: string, start: number, seq: number): string {
  const base = `${CUT_PREFIX}${String(seq).padStart(12, "0")}`;
  // A crash may have come between this copy and the cut. Then the copy is there already, but maybe not yet its name on the disk.
  // (A file system that keeps texts has one sign for every byte that is none. There, equal ones may have been different.)
  const isCopy = (copy: OpenFile): boolean => fs.reading(joinPath(dir, LOG_NAME), (log) => sameBytes(log, start, copy)) === true && isText(copy);
  const again = fs.list(dir).find((name) => name.startsWith(base) && !name.endsWith(".tmp") && fs.reading(joinPath(dir, name), isCopy));
  if (again !== undefined) {
    fs.fsync(joinPath(dir, again));
    fs.fsyncDir(dir);
    return again;
  }
  const name = freeName(fs, dir, base, "");
  writeWhole(fs, dir, name, (tmp) => fs.copyEnd(joinPath(dir, LOG_NAME), start, tmp));
  return name;
}

/** A name that no file has yet, so that nothing that was kept before is replaced: `base.stale`, `base.2.stale`, ... */
function freeName(fs: FileSystem, dir: string, base: string, suffix: string): string {
  const names = new Set(fs.list(dir));
  let name = `${base}${suffix}`;
  for (let n = 2; names.has(name); n++) name = `${base}.${n}${suffix}`;
  return name;
}

const limitsPosition = (c: RiskConfig): boolean => c.maxAbsPosition !== undefined || c.overrides?.some((o) => o.maxAbsPosition !== undefined) === true;

/**
 * Looks at every event of a log and knows if a version before this one may have given another answer somewhere. That is only possible
 * - after a position limit was set later than in the first event: only then can a trader be beyond it (D70), or
 * - after orders for more than 2^53 - 1 lots together: only then was a sum rounded, and only then can the bound of D74 be reached.
 */
export class RulesWatch {
  private limitSince = Infinity;
  private lots = 0;
  private lotsSince = Infinity;

  see({ seq, command }: SequencedEvent): void {
    if (seq > 1 && command.type === "ConfigSet" && limitsPosition(command.config)) this.limitSince = Math.min(this.limitSince, seq);
    this.lotsOf(seq, "qty" in command ? command.qty : command.type === "Amend" ? (command.newTotalQty ?? command.newQty ?? 0) : 0);
  }

  /** The same for an event that is no ConfigSet: only its lots count. */
  lotsOf(seq: number, lots: number): void {
    this.lots += lots;
    if (this.lots > LARGEST_POSITION) this.lotsSince = Math.min(this.lotsSince, seq);
  }

  /** The rules that a snapshot after event `lastSeq` has to be made by, so that its answers are the ones of today. 0: any. */
  needed(lastSeq = Infinity): number {
    return this.lotsSince < lastSeq ? 74 : this.limitSince < lastSeq ? 70 : 0;
  }
}

function describeOtherRules(dir: string, snapshot: string, seq: number | undefined): string {
  return [
    `${joinPath(dir, LOG_NAME)}: this version gives other answers than the one that ran this market${seq === undefined ? "" : `, from event ${seq} on`}. No file was changed.`,
    `  Older versions refused some orders that bring a trader back towards his position limit, and this one accepts them, as the rule says`,
    `  (D32, D70). They also rounded sums above 2^53 lots, which can change a position or the price of an auction (D74).`,
    `  ${snapshot} has the state with the old answers. What the traders were told can't be changed by recovery, so this is for you to decide.`,
    `  - To go on as it was, use the older version for this market.`,
    `  - To go on with the right rules, move all snapshots (snap-*.json) out of ${dir}. The next start replays the log: then the`,
    `    answers of this version count, although the senders were told otherwise.`,
  ].join("\n");
}

/** The log is complete and can be read, but it is another one. */
function describeChange(dir: string, good: number, wrong: Compared["wrong"], closed: Head | undefined): string {
  const what = wrong === undefined ? `has ${good} events, but the market was closed after event ${closed?.seq}: the others are not from this program` : `is not as it was written: something between event ${wrong.after + 1} and event ${wrong.upTo} is different`;
  return [
    `${joinPath(dir, LOG_NAME)} ${what}. No file was changed.`,
    `  Every record there can be read and has the right checksum, so this was no accident of the disk. Somebody, or another program, has changed the log.`,
    ...(wrong === undefined ? [`  It is also like this if a version of this program that does not know ${CHAIN_NAME} has run the market since then.`] : []),
    `  - If you have a good copy of the log, put it back.`,
    `  - If you know who has changed it, and want to go on with the log as it is, move ${CHAIN_NAME} out of ${dir}. The next start begins`,
    `    a new one, and nobody can say later if the events before it are as they were written.`,
  ].join("\n");
}

/** What is wrong, what is still there, and what somebody can do about it. */
function describeDamage(fs: FileSystem, dir: string, log: LogScan | undefined, ahead: readonly string[], beyond: Head | undefined): string {
  const path = joinPath(dir, LOG_NAME);
  const behind = log === undefined ? undefined : fs.reading(path, (file) => goodRecordsBehind(file, log.validLength));
  const newest = ahead[0];
  const whole = ahead.find((name) => readSnapshot(fs, joinPath(dir, name)).ok);
  const problem = log === undefined ? "is missing" : log.stop === undefined ? `ends after event ${log.count}` : `is damaged: ${log.stop}`;
  return [
    `${path} ${problem}. No file was changed.`,
    ...(behind === undefined ? [] : [`  Behind the damage there are ${behind.count} good record(s), number ${behind.first} to ${behind.last}.`]),
    ...(newest === undefined ? [] : [`  ${newest} was written after event ${eventsOf(newest)}, so the log had at least that many.`]),
    ...(beyond === undefined ? [] : [`  ${CHAIN_NAME} was written until event ${beyond.seq}, so the log had at least that many.`]),
    ...(whole === undefined ? [] : [`  ${whole} is good and has the state after event ${snapshotSeq(whole)}.`]),
    `  A crash does not leave this behind. Events that were confirmed may be lost, so this is not for recovery to decide.`,
    `  - If you have a good copy of the log, put it back.`,
    `  - To go on after event ${log?.count ?? 0} without the rest:  npm run recover -- ${dir} --accept-loss`,
    `    What is cut off the log is then kept in a file next to it, and later snapshots are kept, too.`,
  ].join("\n");
}
