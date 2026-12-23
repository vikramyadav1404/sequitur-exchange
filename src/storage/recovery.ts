// CRASH RECOVERY (D41, D49): latest valid snapshot + replay of the log suffix.
//
// 1. Scan the log and keep its longest valid prefix (stop at a torn, corrupt or out-of-sequence
//    record); cut the file there, so new appends continue from a clean end. fsync it: some of what was
//    just read may only be in the operating system's cache.
// 2. Set aside every snapshot beyond that prefix. The log will now grow along another history, and once
//    it is long enough such a snapshot would look usable again.
// 3. Try the other snapshots newest first. Use the first one that decodes and whose hashes match.
// 4. Replay the log events after the snapshot's lastSeq.
// Recovery never throws on bad data and never invents events: the result is always the state after
// some prefix of the records in the log, and all of it is durable. A failed fsync is thrown (D39).
// One thing is not bad data: a record with the right checksum that this version can't read. A newer version has
// written it, so cutting the log there would delete good events. Recovery then throws UnknownRecordError, and no file
// is changed (D59).

import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import { scanLog } from "../log/eventLog.js";
import type { SequencedEvent } from "../domain/types.js";
import { joinPath, type FileSystem } from "./fs.js";
import { decodeSnapshot, listSnapshots, snapshotSeq } from "./snapshot.js";

export const LOG_NAME = "log.ndjson";
/** Added to the name of a snapshot that is beyond the log. `listSnapshots` does not list such files. */
export const STALE_SUFFIX = ".stale";

export type Recovered = {
  readonly state: EngineState;
  readonly events: readonly SequencedEvent[]; // the valid log prefix (all of it, not only the replayed suffix)
  readonly from: string; // "empty" or the snapshot file used
  readonly replayed: number; // events replayed on top of the snapshot
  readonly truncatedChars: number; // how much of the log file was cut off
  readonly logProblem: string | undefined; // why the log scan stopped early
  readonly skippedSnapshots: readonly string[]; // snapshot files that were not usable, with the reason
};

/** The log holds a record that is not damaged but that this version does not know. Nothing was changed. */
export class UnknownRecordError extends Error {}

export function recover(fs: FileSystem, dir: string): Recovered {
  const logPath = joinPath(dir, LOG_NAME);
  const file = fs.read(logPath);
  const text = file ?? "";
  const scan = scanLog(text);
  if (scan.unknownRecord) {
    throw new UnknownRecordError(
      `${logPath}, ${scan.stop}. The checksum of this record is right, so it is not damaged: a newer version of this program has written it. No file was changed.`,
    );
  }
  const truncatedChars = text.length - scan.validLength;
  if (truncatedChars > 0) fs.truncate(logPath, scan.validLength);
  if (file !== undefined) fs.fsync(logPath);

  const skipped: string[] = [];
  const usable: string[] = [];
  for (const name of listSnapshots(fs, dir)) {
    const seq = snapshotSeq(name);
    if (seq <= scan.events.length) {
      usable.push(name);
      continue;
    }
    fs.rename(joinPath(dir, name), joinPath(dir, `${name}${STALE_SUFFIX}`)); // kept, but never read again
    skipped.push(`${name}: lastSeq ${seq} is beyond the log (${scan.events.length} events)`);
  }
  // The new names, and the log's own name (its creator may have died before this), must survive a crash.
  if (file !== undefined || skipped.length > 0) fs.fsyncDir(dir);

  let state = initialState();
  let from = "empty";
  for (const name of usable) {
    const t = fs.read(joinPath(dir, name));
    const r = t === undefined ? { ok: false as const, error: "missing" } : decodeSnapshot(t);
    if (!r.ok) {
      skipped.push(`${name}: ${r.error}`);
      continue;
    }
    if (r.value.lastSeq !== snapshotSeq(name)) {
      skipped.push(`${name}: holds lastSeq ${r.value.lastSeq}`);
      continue;
    }
    state = r.value;
    from = name;
    break;
  }
  const suffix = scan.events.slice(state.lastSeq);
  for (const e of suffix) state = stepInPlace(state, e).state;
  return { state, events: scan.events, from, replayed: suffix.length, truncatedChars, logProblem: scan.stop, skippedSnapshots: skipped };
}
