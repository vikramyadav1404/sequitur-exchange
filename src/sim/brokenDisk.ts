// A FIX UNDONE (D57): a simulated disk on which one step of recovery has no effect, as if the bug it fixed were still
// there (BUG_DIARY B4 to B6). Recovery itself is not changed. It shows what the step is for: run `simulate` with
// such a disk and it finds the bug again.

import { afterRecord, EMPTY_LOG, scanLog } from "../log/eventLog.js";
import { dirOf, joinPath } from "../storage/fs.js";
import { CUT_PREFIX, LOG_NAME, STALE_SUFFIX } from "../storage/recovery.js";
import { snapshotSeq } from "../storage/snapshot.js";
import { SimFileSystem } from "./simFs.js";

/** The bugs that can be brought back: the step of recovery that then has no effect, and a seed that shows it within 60 steps. */
export const UNDOABLE = {
  B4: { step: "set aside the snapshots that are ahead of the log", seed: 147 },
  B5: { step: "fsync the log", seed: 36 },
  B6: { step: "fsync the directory", seed: 2 },
} as const;
export type Undoable = keyof typeof UNDOABLE;

export class BrokenDisk extends SimFileSystem {
  /** From the first thing that a start of the exchange does (make its directory) until something is written. */
  private recovering?: boolean;
  /** The next fsync of the directory is for a file with what was cut off the log, not for the log itself. */
  private keeping?: boolean;

  constructor(private readonly undo: Undoable) {
    super();
  }

  override mkdir(dir: string): void {
    this.recovering = true;
    super.mkdir(dir);
  }
  override append(path: string, data: string, at?: number): void {
    this.recovering = false;
    super.append(path, data, at);
  }
  /** Since D63 a snapshot says to which log it belongs, and that would stop B4, too. So here it always names the one next to it. */
  override read(path: string): string | undefined {
    const text = super.read(path);
    if (this.undo !== "B4" || !path.endsWith(".json")) return text;
    const dir = dirOf(path);
    const lastSeq = snapshotSeq(path.slice(dir.length + 1));
    let end = EMPTY_LOG;
    scanLog(super.read(joinPath(dir, LOG_NAME)) ?? "", (line, seq) => {
      if (seq <= lastSeq) end = afterRecord(end, line);
    });
    return text?.replace(/"log":"[0-9a-f]{8}"/, `"log":"${end.sum}"`);
  }

  override rename(from: string, to: string): void {
    if (this.undo === "B4" && to.endsWith(STALE_SUFFIX)) return;
    this.keeping = to.includes(CUT_PREFIX);
    super.rename(from, to);
  }
  override fsync(path: string): void {
    if (this.undo === "B5" && this.recovering && path.endsWith(LOG_NAME)) return;
    super.fsync(path);
  }
  override fsyncDir(dir: string): void {
    if (this.undo === "B6" && this.recovering && !this.keeping) return;
    this.keeping = false;
    super.fsyncDir(dir);
  }
}
