// CRASH RECOVERY (D41, D49, D63): latest valid snapshot + replay of the log suffix.
//
// 1. Scan the log and keep its longest valid prefix (stop at a torn, corrupt or out-of-sequence record).
// 2. Look at what comes after it. A crash can leave one write there that was not finished (src/storage/logEnd.ts). It is copied
//    to a file of its own and then cut off, so that new appends continue from a clean end.
//    Anything else is damage: records that were complete once, and maybe confirmed. So is a snapshot that is ahead of the log,
//    because the log is always flushed first. Then recovery throws DamagedLogError and changes no file. Only somebody
//    who runs the market can decide to go on without these events (`acceptLoss`); what is cut off then is kept, too.
// 3. fsync the log: some of what was just read may only be in the operating system's cache.
// 4. After an accepted loss, set aside every snapshot beyond the prefix. The log will now grow along another history, and
//    once it is long enough such a snapshot would look usable again.
// 5. Try the other snapshots newest first. Use the first one that decodes, whose hashes match and that belongs to this log.
//    One from an older version does not say to which log it belongs. Then the log has to give the same state.
// 6. Replay the log events after the snapshot's lastSeq.
// So recovery never invents events and never destroys what it read: the result is always the state after some prefix of the
// records in the log, all of it is durable, and nothing is left out without a word. A failed fsync is thrown (D39).
// One more thing is refused: a record with the right checksum that this version can't read. A newer version has
// written it, so cutting the log there would delete good events. Recovery then throws UnknownRecordError, and no file
// is changed (D59).

import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import { afterRecord, EMPTY_LOG, scanLog, type LogEnd } from "../log/eventLog.js";
import type { SequencedEvent } from "../domain/types.js";
import { joinPath, writeWhole, type FileSystem } from "./fs.js";
import { goodRecords, isUnfinishedWrite } from "./logEnd.js";
import { decodeSnapshot, encodeSnapshot, listSnapshots, namesItsLog, snapshotSeq } from "./snapshot.js";

export const LOG_NAME = "log.ndjson";
/** The name of a file with what was cut off the log begins with this; then comes the number of the first record in it. */
export const CUT_PREFIX = "log.cut-";
/** At the end of the name of a snapshot that is beyond the log. `listSnapshots` does not list such files. */
export const STALE_SUFFIX = ".stale";

export type RecoverOptions = {
  /** The market is damaged, and somebody has decided to go on without the events that are lost. */
  readonly acceptLoss?: boolean;
};

export type Recovered = {
  readonly state: EngineState;
  readonly events: readonly SequencedEvent[]; // the valid log prefix (all of it, not only the replayed suffix)
  readonly logEnd: LogEnd; // where the next record goes
  readonly from: string; // "empty" or the snapshot file used
  readonly replayed: number; // events replayed on top of the snapshot
  readonly truncatedChars: number; // how much of the log file was cut off
  readonly keptIn: string | undefined; // the file that has what was cut off
  readonly logProblem: string | undefined; // why the log scan stopped early
  readonly skippedSnapshots: readonly string[]; // snapshot files that were not usable, with the reason
};

/** The log holds a record that is not damaged but that this version does not know. Nothing was changed. */
export class UnknownRecordError extends Error {}

/** Something that was complete once is damaged or gone. Nothing was changed. */
export class DamagedLogError extends Error {}

/** The steps are above. On a real disk the caller has to hold the lock of the market (src/server/lock.ts, D64). */
export function recover(fs: FileSystem, dir: string, { acceptLoss = false }: RecoverOptions = {}): Recovered {
  const logPath = joinPath(dir, LOG_NAME);
  const file = fs.read(logPath);
  const text = file ?? "";
  const snapshots = listSnapshots(fs, dir);

  let logEnd = EMPTY_LOG;
  const sums = new Map(snapshots.map((name) => [snapshotSeq(name), EMPTY_LOG.sum]));
  const scan = scanLog(text, (line, seq) => {
    logEnd = afterRecord(logEnd, line);
    if (sums.has(seq)) sums.set(seq, logEnd.sum);
  });
  if (scan.unknownRecord) {
    throw new UnknownRecordError(
      `${logPath}, ${scan.stop}. The checksum of this record is right, so it is not damaged: a newer version of this program has written it. No file was changed.`,
    );
  }
  const good = scan.events.length;
  const rest = text.slice(scan.validLength);
  const ahead = snapshots.filter((name) => snapshotSeq(name) > good);
  if (!acceptLoss && (ahead.length > 0 || !(rest === "" || isUnfinishedWrite(rest, scan.validLength)))) {
    throw new DamagedLogError(describeDamage(fs, dir, file === undefined ? undefined : { good, rest, stop: scan.stop }, ahead));
  }

  let keptIn: string | undefined;
  if (rest !== "") {
    keptIn = keepEnd(fs, dir, scan.validLength, good + 1, rest);
    if (fs.read(logPath) !== text) throw new Error(`${logPath} was changed while it was read: another program is writing to it. It was not cut.`);
    fs.truncate(logPath, scan.validLength);
  }
  if (file !== undefined) fs.fsync(logPath);

  const skipped: string[] = [];
  for (const name of ahead) {
    fs.rename(joinPath(dir, name), joinPath(dir, freeName(fs, dir, name, STALE_SUFFIX))); // kept, but never read again
    skipped.push(`${name}: lastSeq ${snapshotSeq(name)} is beyond the log (${good} events)`);
  }
  // The new names, and the log's own name (its creator may have died before this), must survive a crash.
  if (file !== undefined || skipped.length > 0) fs.fsyncDir(dir);

  let state = initialState();
  let from = "empty";
  for (const name of snapshots.slice(ahead.length)) {
    const seq = snapshotSeq(name);
    const t = fs.read(joinPath(dir, name)) ?? "";
    const r = decodeSnapshot(t, (n) => sums.get(n));
    if (!r.ok) {
      skipped.push(`${name}: ${r.error}`);
      continue;
    }
    if (r.value.lastSeq !== seq) {
      skipped.push(`${name}: holds lastSeq ${r.value.lastSeq}`);
      continue;
    }
    if (!namesItsLog(t) && encodeSnapshot(play(initialState(), scan.events.slice(0, seq))) !== encodeSnapshot(r.value)) {
      skipped.push(`${name}: the log next to it gives another state`);
      break; // all of the log is read now anyway, so another snapshot would save nothing
    }
    state = r.value;
    from = name;
    break;
  }
  const suffix = scan.events.slice(state.lastSeq);
  state = play(state, suffix);
  return { state, events: scan.events, logEnd, from, replayed: suffix.length, truncatedChars: rest.length, keptIn, logProblem: scan.stop, skippedSnapshots: skipped };
}

function play(state: EngineState, events: readonly SequencedEvent[]): EngineState {
  for (const e of events) state = stepInPlace(state, e).state;
  return state;
}

/** Copy the end of the log to a file of its own, durably, before it is cut off. Returns the name of that file. */
function keepEnd(fs: FileSystem, dir: string, start: number, seq: number, rest: string): string {
  const base = `${CUT_PREFIX}${String(seq).padStart(12, "0")}`;
  // A crash may have come between this copy and the cut. Then the copy is there already, but maybe not yet its name on the disk.
  // (A byte that is no text reads as U+FFFD, whatever it was, so an equal text with one of these can be other bytes.)
  const again = fs.list(dir).find((name) => name.startsWith(base) && !name.endsWith(".tmp") && fs.read(joinPath(dir, name)) === rest);
  if (again !== undefined && !rest.includes("\ufffd")) {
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

type LogState = { readonly good: number; readonly rest: string; readonly stop: string | undefined };

/** What is wrong, what is still there, and what somebody can do about it. */
function describeDamage(fs: FileSystem, dir: string, log: LogState | undefined, ahead: readonly string[]): string {
  const path = joinPath(dir, LOG_NAME);
  const behind = goodRecords(log?.rest ?? "");
  const newest = ahead[0];
  const whole = ahead.find((name) => decodeSnapshot(fs.read(joinPath(dir, name)) ?? "").ok);
  const problem = log === undefined ? "is missing" : log.stop === undefined ? `ends after event ${log.good}` : `is damaged: ${log.stop}`;
  return [
    `${path} ${problem}. No file was changed.`,
    ...(behind === undefined ? [] : [`  Behind the damage there are ${behind.count} good record(s), number ${behind.first} to ${behind.last}.`]),
    ...(newest === undefined ? [] : [`  ${newest} was written after event ${snapshotSeq(newest)}, so the log had at least that many.`]),
    ...(whole === undefined ? [] : [`  ${whole} is good and has the state after event ${snapshotSeq(whole)}.`]),
    `  A crash does not leave this behind. Events that were confirmed may be lost, so this is not for recovery to decide.`,
    `  - If you have a good copy of the log, put it back.`,
    `  - To go on after event ${log?.good ?? 0} without the rest:  npm run recover -- ${dir} --accept-loss`,
    `    What is cut off the log is then kept in a file next to it, and later snapshots are kept, too.`,
  ].join("\n");
}
