// PURE ENGINE: step(state, event) -> { state, outputs }.
// No clock, no randomness, no I/O. The same state + event always gives the same result.

import { OrderBook } from "../book/orderBook.js";
import { afterOutputs, checkOrder, initialRisk, type RiskState } from "../risk/riskGate.js";
import { assertNever, seqNo, type Output, type SeqNo, type SequencedEvent, type Side } from "../domain/types.js";

export type EngineState = {
  readonly book: OrderBook;
  readonly lastSeq: SeqNo; // 0 = nothing processed yet
  readonly risk: RiskState; // pre-trade risk config, positions and last trade price (D32); never mutated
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
  return { book: new OrderBook(), lastSeq: 0 as SeqNo, risk: initialRisk() };
}

/**
 * Pure step: never changes `state`. Copies the book first, so it costs O(book size) per call.
 * Use it when you need the old state afterwards (tests, what-if checks).
 */
export function step(state: EngineState, event: SequencedEvent): StepResult {
  return stepInPlace({ book: state.book.clone(), lastSeq: state.lastSeq, risk: state.risk }, event);
}

/**
 * Same result as `step`, but takes ownership of `state` and updates its book in place
 * (no copy). The caller must not use the old `state` again. Used by the live exchange and replay.
 */
export function stepInPlace(state: EngineState, event: SequencedEvent): StepResult {
  const expected = state.lastSeq + 1;
  if (event.seq !== expected) throw new SequenceError(expected, event.seq);
  const next = seqNo(event.seq);
  if (!next.ok) throw new Error(next.error); // unreachable: event.seq is a valid SeqNo
  const cmd = event.command;
  let risk = state.risk;
  let outputs: Output[];
  switch (cmd.type) {
    case "ConfigSet":
      // D33: a config change produces no outputs; it only changes what later orders are checked against.
      risk = { ...risk, config: cmd.config };
      outputs = [];
      break;
    case "Cancel":
      outputs = state.book.apply(cmd); // cancels are never blocked by risk
      break;
    case "NewLimit":
    case "NewMarket":
    case "NewIOC":
    case "NewFOK":
    case "Amend": {
      // D32: the gate runs in front of the book; a rejected order never reaches it (and burns no id).
      const reason = checkOrder(risk, cmd, state.book);
      if (reason !== undefined) {
        outputs = [{ type: "Rejected", orderId: cmd.orderId, reason }];
        break;
      }
      outputs = state.book.apply(cmd);
      risk = afterOutputs(risk, outputs, takerSide(cmd, outputs), state.book);
      break;
    }
    default:
      return assertNever(cmd);
  }
  return { state: { book: state.book, lastSeq: next.value, risk }, outputs };
}

/** Side of the aggressing order: the new order's side, or the amended order's side (from Amended). */
function takerSide(cmd: SequencedEvent["command"], outputs: readonly Output[]): Side | undefined {
  if (cmd.type === "Amend") return outputs.find((o) => o.type === "Amended")?.side;
  if (cmd.type === "Cancel" || cmd.type === "ConfigSet") return undefined;
  return cmd.side;
}
