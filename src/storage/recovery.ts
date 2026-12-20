// CRASH RECOVERY (D41): latest valid snapshot + replay of the log suffix.
//
// 1. Scan the log and keep its longest valid prefix (stop at a torn, corrupt or out-of-sequence
//    record); cut the file there, so new appends continue from a clean end.
// 2. Try snapshots newest first. Use the first one that decodes, whose hash matches, and whose
//    lastSeq is not beyond the valid log (a snapshot is never trusted past the log it came from).
// 3. Replay the log events after the snapshot's lastSeq.
// Recovery never throws on bad data and never invents events: the result is always the state after
// some prefix of the records in the log.

import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import { scanLog } from "../log/eventLog.js";
import type { SequencedEvent } from "../domain/types.js";
import { joinPath, type FileSystem } from "./fs.js";
import { decodeSnapshot, listSnapshots } from "./snapshot.js";

export const LOG_NAME = "log.ndjson";

export type Recovered = {
  readonly state: EngineState;
  readonly events: readonly SequencedEvent[]; // the valid log prefix (all of it, not only the replayed suffix)
  readonly from: string; // "empty" or the snapshot file used
  readonly replayed: number; // events replayed on top of the snapshot
  readonly truncatedChars: number; // how much of the log file was cut off
  readonly logProblem: string | undefined; // why the log scan stopped early
  readonly skippedSnapshots: readonly string[]; // snapshot files that were not usable, with the reason
};

export function recover(fs: FileSystem, dir: string): Recovered {
  const logPath = joinPath(dir, LOG_NAME);
  const text = fs.read(logPath) ?? "";
  const scan = scanLog(text);
  const truncatedChars = text.length - scan.validLength;
  if (truncatedChars > 0) {
    fs.truncate(logPath, scan.validLength);
    fs.fsync(logPath);
  }

  let state = initialState();
  let from = "empty";
  const skipped: string[] = [];
  for (const name of listSnapshots(fs, dir)) {
    const t = fs.read(joinPath(dir, name));
    const r = t === undefined ? { ok: false as const, error: "missing" } : decodeSnapshot(t);
    if (!r.ok) {
      skipped.push(`${name}: ${r.error}`);
      continue;
    }
    if (r.value.lastSeq > scan.events.length) {
      skipped.push(`${name}: lastSeq ${r.value.lastSeq} is beyond the log (${scan.events.length} events)`);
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
