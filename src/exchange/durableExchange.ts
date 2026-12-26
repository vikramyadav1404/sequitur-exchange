// DURABLE EXCHANGE (D39-D41): the live exchange on a FileSystem, with a durability policy and
// periodic snapshots. Start it with `open()`: that runs recovery first, then continues the log.

import { stepInPlace, type EngineState } from "../engine/engine.js";
import { FileLogWriter, type Durability } from "../log/eventLog.js";
import { Sequencer, type Clock } from "../sequencer/sequencer.js";
import { joinPath, type FileSystem } from "../storage/fs.js";
import { LOG_NAME, recover, type Recovered, type RecoverOptions } from "../storage/recovery.js";
import type { Chain, ChainNews, Head } from "../storage/chain.js";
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
  /** With `chain`: write a head after so many events (D97); default SEAL_EVERY. */
  readonly sealEvery?: number | undefined;
  readonly largeSnapshots?: number; // from so many ids and orders on a snapshot is written in lines; default LARGE
};

/** More would make `log.chain` longer, and fewer would leave more events without a head if the process is killed. */
export const SEAL_EVERY = 100;

export class DurableExchange {
  private stopped = false;
  private closed = false;
  private mark: string | undefined;
  private lastSnapshot: number; // the event of the newest one that is good; 0 if there is none

  private constructor(
    private state: EngineState,
    private readonly fs: FileSystem,
    private readonly dir: string,
    private readonly writer: FileLogWriter,
    private readonly sequencer: Sequencer,
    private readonly opts: DurableOptions,
    readonly recovered: Recovered,
    private readonly chain: Chain | undefined,
    /** What the start has found out about `log.chain`. Undefined without one. */
    readonly chainNews: ChainNews | undefined,
  ) {
    this.mark = listMarks(fs, dir)[0];
    this.lastSnapshot = recovered.from === "empty" ? 0 : recovered.state.lastSeq - recovered.replayed;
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
    const news = r.chain?.begin();
    const writer = new FileLogWriter(logPath, fs, opts.durability, r.logEnd, r.chain);
    const exchange = new DurableExchange(r.state, fs, dir, writer, new Sequencer(clock, writer, r.state.lastSeq), opts, r, r.chain, news);
    if (r.compared) exchange.snapshot(); // the next start then does not have to replay the whole log again (D73)
    return exchange;
  }

  /** Log first (durable per the policy), then apply. Any error is thrown and stops the exchange. */
  submit(command: EngineCommand, ref?: Ref): { event: SequencedEvent; outputs: Output[] } {
    return this.unlessStopped(() => this.follow(this.sequencer.sequence(command, ref)));
  }

  /** An event that has its place and its time already, because another machine has given them to it (D83). It has to be the next one. */
  take(event: SequencedEvent): Output[] {
    return this.unlessStopped(() => {
      this.sequencer.take(event);
      return this.follow(event).outputs;
    });
  }

  /** Many of them, with one fsync at the end (D86): for a machine that gets old events from another one and does not count before it has them. */
  takeAll(work: () => void): void {
    this.unlessStopped(() => {
      this.writer.together(work);
      this.sealIfDue();
    });
  }

  /** Whatever `work` submits is one write with one fsync at its end, if the policy is "group" (D98). Nobody may hear of it before this returns. */
  submitTogether(work: () => void): void {
    if (this.opts.durability.kind === "group") this.takeAll(work);
    else work();
  }

  /** The event is in the log now. */
  private follow(event: SequencedEvent): { event: SequencedEvent; outputs: Output[] } {
    const r = stepInPlace(this.state, event);
    this.state = r.state;
    this.recovered.watch.see(event);
    const { snapshotEvery: every, snapshotGrowth: growth = 0 } = this.opts;
    if (every !== undefined && event.seq % every === 0) {
      if (event.seq >= this.lastSnapshot * (1 + growth)) this.snapshot();
      else this.moveMark();
    }
    this.sealIfDue();
    return { event, outputs: r.outputs };
  }

  /** Write a snapshot of the current state now. Returns its file name. */
  snapshot(): string {
    return this.unlessStopped(() => {
      this.writer.flush(); // a snapshot must never be ahead of the durable log
      const name = writeSnapshot(this.fs, this.dir, this.state, this.writer.sum(), this.opts.largeSnapshots ?? LARGE, this.recovered.watch.needed() > 0 ? RULES : undefined); // D73
      this.lastSnapshot = this.state.lastSeq;
      return name;
    });
  }

  /** Heads for `log.chain` (D97), when the log is on the disk up to here anyway. Its `flush` is not called for them. */
  private sealIfDue(): void {
    if (this.chain !== undefined && this.chain.open() >= (this.opts.sealEvery ?? SEAL_EVERY) && this.writer.isFlushed()) this.chain.seal();
  }
  /** Write a head now, if there is something new and the log is on the disk up to here. */
  seal(): void {
    this.unlessStopped(() => {
      if (this.writer.isFlushed()) this.chain?.seal();
    });
  }
  /** The SHA-256 of the whole log, for somebody who wants to keep it elsewhere. Undefined without a chain. */
  head(): Head | undefined {
    return this.chain?.head();
  }
  /** Nothing comes after this any more. */
  close(): void {
    if (this.closed) return;
    this.unlessStopped(() => {
      this.writer.flush();
      this.chain?.close();
    });
    this.closed = true;
  }

  /** Is there a good snapshot of the current state? */
  hasSnapshot(): boolean {
    return this.lastSnapshot === this.state.lastSeq;
  }

  /** The last event that is in the newest good snapshot; 0 if there is none. */
  snapshotAt(): number {
    return this.lastSnapshot;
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
    if (this.closed) throw new Error("the exchange is closed");
    try {
      return work();
    } catch (e) {
      this.stopped = true;
      throw e;
    }
  }
}
