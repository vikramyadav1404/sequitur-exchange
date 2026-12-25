// DETERMINISTIC REPLAY + STATE HASHING.
//
// State hash (contract, hash format v7 - D44, D87, D88, D92): SHA-256 (hex) of the canonical JSON
//   {"lastSeq":N,"bids":[[price,[[id,qty,participant],...]],...],"asks":[...],"usedIds":[...],
//    "risk":{"config":[collar,maxOrderQty,maxAbsPosition,[[participant,maxOrderQty,maxAbsPosition],...]],
//            "positions":[[participant,lots],...],"lastTradePrice":price|null},
//    "phase":["Continuous"] | ["PreOpen"] | ["Closed"] |
//            ["ClosingAuction",stage,referencePrice,[bandLo,bandHi],[lo,hi]|null,closeAt|null,[[id,participant,side,qty],...]]}
//   A resting post-only order is [id,qty,participant,"postOnly"] (D29; only when set).
//   From the first amend on that names a whole order (newTotalQty, D87) there is one more key at the end, "filled":[[id,lots],...]: what
//   the resting orders have filled, only those that have, in the order of the book, first the bids. Without such an amend this is format v4.
//   As long as the market is halted (D88) there is "halted":N behind that: the event that has halted it. Otherwise this is format v5.
//   As long as somebody is disabled (D92) "disabled":[[participant,N],...] is the last key, sorted by participant: since which event. Otherwise v6.
// - bids best -> worst, asks best -> worst, orders in FIFO order inside a level
// - usedIds sorted ascending (they decide future duplicate rejects, so they are state)
// Only arrays and fixed key order are used, so the same state always gives the same bytes.

import { createHash } from "node:crypto";
import { canonicalPhase } from "../auction/phase.js";
import { canonicalRisk } from "../risk/riskGate.js";
import { initialState, isHalted, stepInPlace, type EngineState } from "../engine/engine.js";
import { readEvents } from "../storage/logFile.js";
import type { Output, ParticipantId, Price, SeqNo, SequencedEvent, Side } from "../domain/types.js";

export type Checkpoint = { readonly seq: SeqNo; readonly stateHash: string };

/** So many orders or ids are turned into text at once. */
const TOGETHER = 4096;

/** The canonical state in pieces, one after the other. All of it can be longer than one string is allowed to be (D68). */
function canonicalPieces(state: EngineState, take: (piece: string) => void): void {
  let items: unknown[] = [];
  let before = ""; // what comes before the next items
  /** The items so far, as in a list of JSON, but without its brackets. */
  const write = (): void => {
    take(before + JSON.stringify(items).slice(1, -1));
    items = [];
    before = ",";
  };
  const add = (item: unknown): void => {
    if (items.push(item) === TOGETHER) write();
  };
  /** Ends the list with these brackets, and begins the next one. */
  const next = (text: string): void => {
    if (items.length > 0) write();
    take(text);
    before = "";
  };
  const orders = (side: Side): void => {
    let level: Price | undefined; // the one that is open
    state.book.eachOrder(side, (price, o) => {
      if (price !== level) next(`${level === undefined ? "" : "]],"}[${price},[`);
      level = price;
      add(o.postOnly === true ? [o.orderId, o.qty, o.participant, "postOnly"] : [o.orderId, o.qty, o.participant]);
    });
    if (level !== undefined) next("]]");
  };
  take(`{"lastSeq":${state.lastSeq},"bids":[`);
  orders("Buy");
  take('],"asks":[');
  orders("Sell");
  take('],"usedIds":[');
  before = "";
  state.book.eachId(add);
  next(`],"risk":${JSON.stringify(canonicalRisk(state.risk))},"phase":${JSON.stringify(canonicalPhase(state.phase))}`);
  if (state.filledCounts === true) {
    take(',"filled":[');
    for (const side of ["Buy", "Sell"] as const) {
      state.book.eachOrder(side, (_price, o, filled) => {
        if (filled > 0) add([o.orderId, filled]);
      });
    }
    next("]");
  }
  if (isHalted(state)) take(`,"halted":${state.haltedAt}`);
  if (state.disabled.size > 0) take(`,"disabled":${JSON.stringify(canonicalDisabled(state.disabled))}`);
  take("}");
}

/** Who is disabled, and since which event, in a fixed order. */
export const canonicalDisabled = (disabled: EngineState["disabled"]): [ParticipantId, SeqNo][] => [...disabled].sort(([a], [b]) => (a < b ? -1 : 1));

/** All of it as one string. For small states. */
export function canonicalState(state: EngineState): string {
  const pieces: string[] = [];
  canonicalPieces(state, (piece) => pieces.push(piece));
  return pieces.join("");
}

export function stateHash(state: EngineState): string {
  const hash = createHash("sha256");
  let text = "";
  canonicalPieces(state, (piece) => {
    text += piece;
    if (text.length < 1 << 16) return;
    hash.update(text);
    text = "";
  });
  return hash.update(text).digest("hex");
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
