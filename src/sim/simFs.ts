// The simulator's disk (D48): the in-memory file system with its crash model (D37), plus a failure that
// can be set to hit the n-th fsync from now, so it can land inside a snapshot or inside recovery.

import { MemoryFileSystem } from "../storage/fs.js";

export class SimFileSystem extends MemoryFileSystem {
  private countdown = 0; // 0 = nothing armed
  private fired = false;

  /** Make the n-th fsync (of a file or a directory) from now throw. */
  failFsync(nth: number): void {
    this.countdown = nth;
  }

  /** Did an fsync fail since the last call? */
  takeFailure(): boolean {
    const f = this.fired;
    this.fired = false;
    return f;
  }

  override fsync(path: string): void {
    this.tick();
    super.fsync(path);
  }

  override fsyncDir(dir: string): void {
    this.tick();
    super.fsyncDir(dir);
  }

  private tick(): void {
    if (this.countdown === 0) return;
    this.countdown--;
    if (this.countdown > 0) return;
    this.failNextFsync = true;
    this.fired = true;
  }
}
