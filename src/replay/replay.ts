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
import { readLog } from "../log/eventLog.js";
import type { Output, SeqNo, SequencedEvent } from "../domain/types.js";

export type Checkpoint = { readonly seq: SeqNo; readonly stateHash: string };

export function canonicalState(state: EngineState): string {
  const snap = state.book.snapshot();
  const levels = (ls: typeof snap.bids) =>
    ls.map((l) => [l.price, l.orders.map((o) => (o.postOnly === true ? [o.orderId, o.qty, o.participant, "postOnly"] : [o.orderId, o.qty, o.participant]))]);
  return JSON.stringify({
    lastSeq: state.lastSeq,
    bids: levels(snap.bids),
    asks: levels(snap.asks),
    usedIds: state.book.usedIdList(),
    risk: canonicalRisk(state.risk),
    phase: canonicalPhase(state.phase),
  });
}

export function stateHash(state: EngineState): string {
  return createHash("sha256").update(canonicalState(state)).digest("hex");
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

/** Read a log file and replay it. Throws with line numbers if the log has bad lines. */
export function replay(logPath: string, opts: ReplayOptions = {}): ReplayResult {
  const events = readLog(logPath);
  if (!events.ok) throw new Error(`bad log ${logPath}:\n${events.error.join("\n")}`);
  return replayEvents(events.value, opts);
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
