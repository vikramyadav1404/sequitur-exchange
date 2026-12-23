// A FIX UNDONE (D57): a simulated disk on which one step of recovery has no effect, as if the bug it fixed were still
// there (BUG_DIARY B4 to B6). Recovery itself is not changed. It shows what the step is for: run `simulate` with
// such a disk and it finds the bug again.

import { STALE_SUFFIX } from "../storage/recovery.js";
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

  constructor(private readonly undo: Undoable) {
    super();
  }

  override mkdir(dir: string): void {
    this.recovering = true;
    super.mkdir(dir);
  }
  override append(path: string, data: string): void {
    this.recovering = false;
    super.append(path, data);
  }

  override rename(from: string, to: string): void {
    if (this.undo === "B4" && to.endsWith(STALE_SUFFIX)) return;
    super.rename(from, to);
  }
  override fsync(path: string): void {
    if (this.undo === "B5" && this.recovering) return;
    super.fsync(path);
  }
  override fsyncDir(dir: string): void {
    if (this.undo === "B6" && this.recovering) return;
    super.fsyncDir(dir);
  }
}
