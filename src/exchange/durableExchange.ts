// DURABLE EXCHANGE (D39-D41): the live exchange on a FileSystem, with a durability policy and
// periodic snapshots. Start it with `open()`: that runs recovery first, then continues the log.

import { stepInPlace, type EngineState } from "../engine/engine.js";
import { FileLogWriter, type Durability } from "../log/eventLog.js";
import { Sequencer, type Clock } from "../sequencer/sequencer.js";
import { joinPath, type FileSystem } from "../storage/fs.js";
import { LOG_NAME, recover, type Recovered } from "../storage/recovery.js";
import { writeSnapshot } from "../storage/snapshot.js";
import type { EngineCommand, Output, SequencedEvent } from "../domain/types.js";

export type DurableOptions = {
  readonly durability: Durability;
  readonly snapshotEvery?: number; // write a snapshot after every N-th event; absent = never
};

export class DurableExchange {
  private constructor(
    private state: EngineState,
    private readonly fs: FileSystem,
    private readonly dir: string,
    private readonly writer: FileLogWriter,
    private readonly sequencer: Sequencer,
    private readonly opts: DurableOptions,
    readonly recovered: Recovered,
  ) {}

  /** Recover whatever is in `dir` (an empty dir is fine), then accept new commands after it. */
  static open(fs: FileSystem, dir: string, clock: Clock, opts: DurableOptions): DurableExchange {
    fs.mkdir(dir);
    const logPath = joinPath(dir, LOG_NAME);
    if (fs.read(logPath) === undefined) {
      fs.create(logPath);
      fs.fsync(logPath);
      fs.fsyncDir(dir); // the new name must survive a crash too
    }
    const r = recover(fs, dir);
    const writer = new FileLogWriter(logPath, fs, opts.durability);
    return new DurableExchange(r.state, fs, dir, writer, new Sequencer(clock, writer, r.state.lastSeq), opts, r);
  }

  /** Log first (durable per the policy), then apply. An fsync error is thrown: the caller must stop. */
  submit(command: EngineCommand): { event: SequencedEvent; outputs: Output[] } {
    const event = this.sequencer.sequence(command);
    const r = stepInPlace(this.state, event);
    this.state = r.state;
    const every = this.opts.snapshotEvery;
    if (every !== undefined && event.seq % every === 0) this.snapshot();
    return { event, outputs: r.outputs };
  }

  /** Write a snapshot of the current state now. Returns its file name. */
  snapshot(): string {
    this.writer.flush(); // a snapshot must never be ahead of the durable log
    return writeSnapshot(this.fs, this.dir, this.state);
  }

  /** fsync whatever the batch policy has not synced yet. */
  flush(): void {
    this.writer.flush();
  }

  current(): EngineState {
    return this.state;
  }
}
