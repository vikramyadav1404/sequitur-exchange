// DURABLE EXCHANGE (D39-D41): the live exchange on a FileSystem, with a durability policy and
// periodic snapshots. Start it with `open()`: that runs recovery first, then continues the log.

import { stepInPlace, type EngineState } from "../engine/engine.js";
import { FileLogWriter, type Durability } from "../log/eventLog.js";
import { Sequencer, type Clock } from "../sequencer/sequencer.js";
import { joinPath, type FileSystem } from "../storage/fs.js";
import { isLateLimit, LOG_NAME, recover, type Recovered, type RecoverOptions } from "../storage/recovery.js";
import { LARGE, listMarks, RULES, writeMark, writeSnapshot } from "../storage/snapshot.js";
import type { EngineCommand, Output, Ref, SequencedEvent } from "../domain/types.js";

export type DurableOptions = RecoverOptions & {
  readonly durability: Durability;
  readonly snapshotEvery?: number; // write a snapshot after every N-th event; absent = never
  /**
   * With this, only if the log has grown by this share since the last one (0.25: by a quarter), and otherwise a mark (D69). A
   * snapshot holds everything that the market can't forget, so with a fixed interval all of them together would grow with the
   * square of the log.
   */
  readonly snapshotGrowth?: number;
  readonly largeSnapshots?: number; // from so many ids and orders on a snapshot is written in lines; default LARGE
};

export class DurableExchange {
  private stopped = false;
  private mark: string | undefined;
  private lateLimit: boolean; // then snapshots say by which rules they were made (D73)
  private lastSnapshot: number; // the event of the newest one that is good; 0 if there is none

  private constructor(
    private state: EngineState,
    private readonly fs: FileSystem,
    private readonly dir: string,
    private readonly writer: FileLogWriter,
    private readonly sequencer: Sequencer,
    private readonly opts: DurableOptions,
    readonly recovered: Recovered,
  ) {
    this.mark = listMarks(fs, dir)[0];
    this.lastSnapshot = recovered.from === "empty" ? 0 : recovered.state.lastSeq - recovered.replayed;
    this.lateLimit = recovered.lateLimit;
  }

  /**
   * Recover whatever is in `dir` (an empty dir is fine), then accept new commands after it. Throws, and changes nothing, if
   * the market there is damaged (D63). On a real disk the caller has to hold the market's lock (src/server/lock.ts, D64).
   */
  static open(fs: FileSystem, dir: string, clock: Clock, opts: DurableOptions): DurableExchange {
    fs.mkdir(dir);
    const r = recover(fs, dir, opts); // also makes the log and its name durable
    const logPath = joinPath(dir, LOG_NAME);
    if (!fs.list(dir).includes(LOG_NAME)) {
      fs.create(logPath);
      fs.fsync(logPath);
      fs.fsyncDir(dir);
    }
    const writer = new FileLogWriter(logPath, fs, opts.durability, r.logEnd);
    const exchange = new DurableExchange(r.state, fs, dir, writer, new Sequencer(clock, writer, r.state.lastSeq), opts, r);
    if (r.compared) exchange.snapshot(); // the next start then does not have to replay the whole log again (D73)
    return exchange;
  }

  /** Log first (durable per the policy), then apply. Any error is thrown and stops the exchange. */
  submit(command: EngineCommand, ref?: Ref): { event: SequencedEvent; outputs: Output[] } {
    return this.unlessStopped(() => {
      const event = this.sequencer.sequence(command, ref);
      const r = stepInPlace(this.state, event);
      this.state = r.state;
      this.lateLimit ||= isLateLimit(event);
      const { snapshotEvery: every, snapshotGrowth: growth = 0 } = this.opts;
      if (every !== undefined && event.seq % every === 0) {
        if (event.seq >= this.lastSnapshot * (1 + growth)) this.snapshot();
        else this.moveMark();
      }
      return { event, outputs: r.outputs };
    });
  }

  /** Write a snapshot of the current state now. Returns its file name. */
  snapshot(): string {
    return this.unlessStopped(() => {
      this.writer.flush(); // a snapshot must never be ahead of the durable log
      const name = writeSnapshot(this.fs, this.dir, this.state, this.writer.sum(), this.opts.largeSnapshots ?? LARGE, this.lateLimit ? RULES : undefined);
      this.lastSnapshot = this.state.lastSeq;
      return name;
    });
  }

  /** Is there a good snapshot of the current state? */
  hasSnapshot(): boolean {
    return this.lastSnapshot === this.state.lastSeq;
  }

  private moveMark(): void {
    this.writer.flush(); // it says how long the durable log is
    this.mark = writeMark(this.fs, this.dir, this.state.lastSeq, this.mark);
  }

  /** fsync whatever the batch policy has not synced yet. */
  flush(): void {
    this.unlessStopped(() => this.writer.flush());
  }

  current(): EngineState {
    return this.state;
  }

  /**
   * After an error (a failed fsync, D39) the log may hold a record this object never applied, so its
   * state and its next seq can no longer be trusted: refuse everything until `open()` has recovered.
   */
  private unlessStopped<T>(work: () => T): T {
    if (this.stopped) throw new Error("the exchange stopped after an error; open it again to recover");
    try {
      return work();
    } catch (e) {
      this.stopped = true;
      throw e;
    }
  }
}
