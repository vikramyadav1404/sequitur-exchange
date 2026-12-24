// SEQUENCER: gives every incoming command the next sequence number and a timestamp,
// then appends it to the log. Once logged, the event's place in the order is final.

import type { LogWriter } from "../log/eventLog.js";
import type { EngineCommand, Ref, SeqNo, SequencedEvent } from "../domain/types.js";

/** Time is injected, so tests and replays never depend on the real clock. */
export interface Clock {
  now(): number; // integer milliseconds
}

/** The only real clock in the project. Used by CLIs, never by the engine or books. */
export const systemClock: Clock = { now: () => Date.now() };

/** Deterministic clock for tests and sample logs: start, start + step, start + 2*step, ... */
export class FakeClock implements Clock {
  constructor(
    private t = 0,
    private readonly stepMs = 1,
  ) {}
  now(): number {
    const v = this.t;
    this.t += this.stepMs;
    return v;
  }
}

export class Sequencer {
  private lastSeq: number;

  constructor(
    private readonly clock: Clock,
    private readonly log: LogWriter,
    lastSeq: SeqNo = 0 as SeqNo, // continue an existing log from here
  ) {
    this.lastSeq = lastSeq;
  }

  /** `ref`: the sender's own number for this command, if there is one (D59). */
  sequence(command: EngineCommand, ref?: Ref): SequencedEvent {
    const ts = this.clock.now();
    if (!Number.isSafeInteger(ts)) throw new Error(`clock returned a non-integer time: ${ts}`);
    const event: SequencedEvent = { seq: (this.lastSeq + 1) as SeqNo, ts, ...(ref === undefined ? {} : { ref }), command };
    this.take(event);
    return event;
  }

  /** The next event, which has its number and its time already. */
  take(event: SequencedEvent): void {
    if (event.seq !== this.lastSeq + 1) throw new Error(`event ${event.seq} can't come after event ${this.lastSeq}`);
    this.log.append(event); // log first: an event exists only once it is durable
    this.lastSeq = event.seq;
  }
}
