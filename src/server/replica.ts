// A COPY OF THE SERVER'S MARKET (D58), kept by a client from the log lines alone: the same engine applies the same events,
// so the state must be the same. The server's state hashes show if it is. Used by the web app and by the tests.

import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import { parseEventLine } from "../log/eventLog.js";
import { stateHash } from "../replay/replay.js";
import { err, ok, type Output, type Result, type SequencedEvent } from "../domain/types.js";
import { crcOf, START, type Cursor, type LogReply } from "./protocol.js";

export class Replica {
  private state: EngineState;
  private cursor: Cursor;
  private checkedAt = 0;
  /** The first event that this copy has replayed itself. */
  readonly begunAfter: number;

  /**
   * From the first event on, or from a state that the server has given (D81). `expected` is such a state's hash: a copy that has all events
   * compares its own after the same event, and then it is known that the state was right.
   */
  constructor(
    from?: { readonly state: EngineState; readonly cursor: Cursor },
    private readonly expected?: { readonly seq: number; readonly stateHash: string },
  ) {
    this.state = from?.state ?? initialState();
    this.cursor = from?.cursor ?? START;
    this.begunAfter = this.cursor.after;
  }

  current(): EngineState {
    return this.state;
  }

  /** What to ask the server for: everything after this event. */
  position(): Cursor {
    return this.cursor;
  }

  /** The last event after which this copy had the server's state hash; 0 if none was compared yet. */
  checked(): number {
    return this.checkedAt;
  }

  /**
   * Apply the events of a reply that are new here; `each` sees every one of them with the engine's outputs. Two replies may
   * overlap. An error means that this copy can't be trusted any more: start again with a new one.
   */
  absorb(reply: LogReply, each: (event: SequencedEvent, outputs: readonly Output[]) => void = () => {}): Result<void> {
    for (const line of reply.lines) {
      const e = parseEventLine(line);
      if (!e.ok) return err(`the server sent an event that can't be read: ${e.error}`);
      const { seq } = e.value;
      if (seq <= this.cursor.after) continue;
      if (seq !== this.cursor.after + 1) return err(`event ${this.cursor.after + 1} is missing`);
      const r = stepInPlace(this.state, e.value);
      this.state = r.state;
      this.cursor = { after: seq, crc: crcOf(line) };
      each(e.value, r.outputs);
      if (this.expected?.seq === seq && stateHash(this.state) !== this.expected.stateHash) return err(`the state that the server has given for event ${seq} was not the one that the log gives`);
      if (reply.check?.seq !== seq) continue;
      if (stateHash(this.state) !== reply.check.stateHash) return err(`this copy differs from the server after event ${seq}`);
      this.checkedAt = seq;
    }
    return ok(undefined);
  }
}
