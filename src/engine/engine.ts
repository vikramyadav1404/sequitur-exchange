// PURE ENGINE: step(state, event) -> { state, outputs }.
// No clock, no randomness, no I/O. The same state + event always gives the same result.

import { OrderBook } from "../book/orderBook.js";
import { seqNo, type Output, type SeqNo, type SequencedEvent } from "../domain/types.js";

export type EngineState = {
  readonly book: OrderBook;
  readonly lastSeq: SeqNo; // 0 = nothing processed yet
};

export type StepResult = { readonly state: EngineState; readonly outputs: Output[] };

/** Thrown when an event arrives out of order. This is a system fault (lost or duplicated event), not bad user input. */
export class SequenceError extends Error {
  constructor(
    readonly expected: number,
    readonly got: number,
  ) {
    super(`sequence error: expected seq ${expected}, got ${got}`);
    this.name = "SequenceError";
  }
}

export function initialState(): EngineState {
  return { book: new OrderBook(), lastSeq: 0 as SeqNo };
}

/**
 * Pure step: never changes `state`. Copies the book first, so it costs O(book size) per call.
 * Use it when you need the old state afterwards (tests, what-if checks).
 */
export function step(state: EngineState, event: SequencedEvent): StepResult {
  return stepInPlace({ book: state.book.clone(), lastSeq: state.lastSeq }, event);
}

/**
 * Same result as `step`, but takes ownership of `state` and updates its book in place
 * (no copy). The caller must not use the old `state` again. Used by the live exchange and replay.
 */
export function stepInPlace(state: EngineState, event: SequencedEvent): StepResult {
  const expected = state.lastSeq + 1;
  if (event.seq !== expected) throw new SequenceError(expected, event.seq);
  const outputs = state.book.apply(event.command);
  const next = seqNo(event.seq);
  if (!next.ok) throw new Error(next.error); // unreachable: event.seq is a valid SeqNo
  return { state: { book: state.book, lastSeq: next.value }, outputs };
}
