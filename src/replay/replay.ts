// DETERMINISTIC REPLAY + STATE HASHING.
//
// State hash (contract, hash format v4 - D44): SHA-256 (hex) of the canonical JSON
//   {"lastSeq":N,"bids":[[price,[[id,qty,participant],...]],...],"asks":[...],"usedIds":[...],
//    "risk":{"config":[collar,maxOrderQty,maxAbsPosition,[[participant,maxOrderQty,maxAbsPosition],...]],
//            "positions":[[participant,lots],...],"lastTradePrice":price|null},
//    "phase":["Continuous"] | ["PreOpen"] | ["Closed"] |
//            ["ClosingAuction",stage,referencePrice,[bandLo,bandHi],[lo,hi]|null,closeAt|null,[[id,participant,side,qty],...]]}
//   A resting post-only order is [id,qty,participant,"postOnly"] (D29; only when set).
// - bids best -> worst, asks best -> worst, orders in FIFO order inside a level
// - usedIds sorted ascending (they decide future duplicate rejects, so they are state)
// Only arrays and fixed key order are used, so the same state always gives the same bytes.

import { createHash } from "node:crypto";
import { canonicalPhase } from "../auction/phase.js";
import { canonicalRisk } from "../risk/riskGate.js";
import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import { readEvents } from "../storage/logFile.js";
import type { Output, Price, SeqNo, SequencedEvent, Side } from "../domain/types.js";

export type Checkpoint = { readonly seq: SeqNo; readonly stateHash: string };

/** The canonical state in pieces, one after the other. All of it can be longer than one string is allowed to be (D68). */
function canonicalPieces(state: EngineState, take: (piece: string) => void, size = 1 << 16): void {
  let text = "";
  const write = (more: string): void => {
    text += more;
    if (text.length < size) return;
    take(text);
    text = "";
  };
  const orders = (side: Side): void => {
    let at: Price | undefined; // the level that is open
    state.book.eachOrder(side, (price, o) => {
      write(price === at ? "," : `${at === undefined ? "" : "]],"}[${price},[`);
      write(`[${o.orderId},${o.qty},${JSON.stringify(o.participant)}${o.postOnly === true ? ',"postOnly"' : ""}]`);
      at = price;
    });
    if (at !== undefined) write("]]");
  };
  write(`{"lastSeq":${state.lastSeq},"bids":[`);
  orders("Buy");
  write('],"asks":[');
  orders("Sell");
  write('],"usedIds":[');
  let comma = "";
  state.book.eachId((id) => {
    write(`${comma}${id}`);
    comma = ",";
  });
  take(`${text}],"risk":${JSON.stringify(canonicalRisk(state.risk))},"phase":${JSON.stringify(canonicalPhase(state.phase))}}`);
}

/** All of it as one string. For small states. */
export function canonicalState(state: EngineState): string {
  const pieces: string[] = [];
  canonicalPieces(state, (piece) => pieces.push(piece));
  return pieces.join("");
}

export function stateHash(state: EngineState): string {
  const hash = createHash("sha256");
  canonicalPieces(state, (piece) => hash.update(piece));
  return hash.digest("hex");
}

/** Emits a checkpoint after every `every`-th event (seq divisible by `every`). */
export class CheckpointTracker {
  readonly checkpoints: Checkpoint[] = [];
  constructor(private readonly every: number) {
    if (!Number.isSafeInteger(every) || every <= 0) throw new Error(`checkpoint interval must be a positive integer, got ${every}`);
  }
  observe(state: EngineState): void {
    if (state.lastSeq % this.every === 0) this.checkpoints.push({ seq: state.lastSeq, stateHash: stateHash(state) });
  }
}

export type ReplayOptions = {
  readonly until?: number; // stop after this seq (inclusive)
  readonly checkpointEvery?: number; // default 100
};

export type ReplayResult = {
  readonly state: EngineState;
  readonly checkpoints: Checkpoint[];
  readonly outputs: Output[][]; // outputs of each processed event, in order
};

/** Replay events through the engine from an empty state. */
export function replayEvents(events: readonly SequencedEvent[], opts: ReplayOptions = {}): ReplayResult {
  let state = initialState();
  const tracker = new CheckpointTracker(opts.checkpointEvery ?? 100);
  const outputs: Output[][] = [];
  for (const event of events) {
    if (opts.until !== undefined && event.seq > opts.until) break;
    const r = stepInPlace(state, event);
    state = r.state;
    outputs.push(r.outputs);
    tracker.observe(state);
  }
  return { state, checkpoints: tracker.checkpoints, outputs };
}

/** Replay a log file of any length (D66): `each` gets every event with its outputs. Throws with line numbers if the log has bad lines. */
export function replayFile(logPath: string, each: (event: SequencedEvent, outputs: Output[], state: EngineState) => void, until = Infinity): EngineState {
  let state = initialState();
  const read = readEvents(logPath, (event) => {
    if (event.seq > until) return true; // the rest of the log is still checked
    const r = stepInPlace(state, event);
    state = r.state;
    each(event, r.outputs, state);
    return true;
  });
  if (!read.ok) throw new Error(`bad log ${logPath}:\n${read.error.join("\n")}`);
  return state;
}

/** The same with everything that `replayEvents` gives. For short logs. */
export function replay(logPath: string, opts: ReplayOptions = {}): ReplayResult {
  const tracker = new CheckpointTracker(opts.checkpointEvery ?? 100);
  const outputs: Output[][] = [];
  const each = (_event: SequencedEvent, out: Output[], state: EngineState): void => {
    outputs.push(out);
    tracker.observe(state);
  };
  return { state: replayFile(logPath, each, opts.until), checkpoints: tracker.checkpoints, outputs };
}

/** Compare expected checkpoints with actual ones. Returns the first problem, or undefined if all match. */
export function firstMismatch(expected: readonly Checkpoint[], actual: readonly Checkpoint[]): string | undefined {
  const bySeq = new Map(actual.map((c) => [c.seq, c.stateHash]));
  for (const e of expected) {
    const got = bySeq.get(e.seq);
    if (got === undefined) return `seq ${e.seq}: no checkpoint in this replay (log shorter, or different interval?)`;
    if (got !== e.stateHash) return `seq ${e.seq}: hash mismatch\n  expected ${e.stateHash}\n  got      ${got}`;
  }
  return undefined;
}
