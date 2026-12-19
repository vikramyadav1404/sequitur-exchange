// LIVE EXCHANGE: sequencer -> log -> engine, one command at a time.
// This is the "live run". Replay (src/replay) must reach exactly the same state from the log alone.

import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import type { LogWriter } from "../log/eventLog.js";
import { CheckpointTracker, type Checkpoint } from "../replay/replay.js";
import { Sequencer, type Clock } from "../sequencer/sequencer.js";
import type { EngineCommand, Output, SequencedEvent } from "../domain/types.js";

export class LiveExchange {
  private state: EngineState = initialState();
  private readonly sequencer: Sequencer;
  private readonly tracker: CheckpointTracker;

  constructor(clock: Clock, log: LogWriter, checkpointEvery = 100) {
    this.sequencer = new Sequencer(clock, log);
    this.tracker = new CheckpointTracker(checkpointEvery);
  }

  submit(command: EngineCommand): { event: SequencedEvent; outputs: Output[] } {
    const event = this.sequencer.sequence(command);
    const r = stepInPlace(this.state, event);
    this.state = r.state;
    this.tracker.observe(this.state);
    return { event, outputs: r.outputs };
  }

  current(): EngineState {
    return this.state;
  }

  checkpoints(): readonly Checkpoint[] {
    return this.tracker.checkpoints;
  }
}
