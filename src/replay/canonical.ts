// WHAT A REPLAY PRINTS WHEN IT IS COMPARED WITH THE OCAML ENGINE (D54), one JSON line each:
//   {"seq":1,"outputs":[...]}                        every event
//   {"seq":25,"stateHash":"..."}                     after every n-th event: the same line as in a checkpoint file
//   {"lastSeq":...,"bids":...}                       the state at the end, exactly the text that is hashed
//   {"events":200,"validBytes":12345,"stateHash":"..."}   its hash, and how much of the log was valid
// ocaml/bin/replay.ml prints the same bytes for the same log. A damaged log is replayed up to its first bad record.

import { initialState, stepInPlace } from "../engine/engine.js";
import { scanLog } from "../log/eventLog.js";
import { assertNever, type Output } from "../domain/types.js";
import { canonicalState, stateHash } from "./replay.js";

/** The fields of each output in their fixed order, so the text does not depend on how the object was built. */
export function canonicalOutput(o: Output): Record<string, unknown> {
  switch (o.type) {
    case "Accepted":
      return { type: o.type, orderId: o.orderId };
    case "Rejected":
      return { type: o.type, orderId: o.orderId, reason: o.reason };
    case "Fill":
      return { type: o.type, makerId: o.makerId, takerId: o.takerId, price: o.price, qty: o.qty, ...(o.auction === true ? { auction: true } : {}) };
    case "Cancelled":
      return { type: o.type, orderId: o.orderId, remainingQty: o.remainingQty, ...(o.selfMatch === true ? { selfMatch: true } : {}), ...(o.byAmend === true ? { byAmend: true } : {}) };
    case "Amended":
      return { type: o.type, orderId: o.orderId, side: o.side, price: o.price, qty: o.qty, ...(o.filled === undefined ? {} : { filled: o.filled }) };
    case "Reduced":
      return { type: o.type, orderId: o.orderId, by: o.by, remainingQty: o.remainingQty };
    case "PhaseChanged":
      return { type: o.type, phase: o.phase };
    case "PhaseChangeRejected":
      return { type: o.type, from: o.from, to: o.to, ...(o.halted === true ? { halted: true } : {}) };
    case "Uncrossed":
      return { type: o.type, price: o.price, volume: o.volume };
    case "Halted":
    case "Resumed":
    case "Disabled":
    case "Enabled":
      return { type: o.type, since: o.since };
    case "AllCancelled":
      return { type: o.type, orders: o.orders };
    case "CancelAllRejected":
      return { type: o.type, reason: o.reason };
    default:
      return assertNever(o);
  }
}

/** Replay the valid prefix of a log and return the lines above, each with its newline. */
export function canonicalReplay(text: string, every: number): string {
  const { events, validLength } = scanLog(text);
  let state = initialState();
  const lines: string[] = [];
  for (const event of events) {
    const r = stepInPlace(state, event);
    state = r.state;
    lines.push(JSON.stringify({ seq: event.seq, outputs: r.outputs.map(canonicalOutput) }));
    if (event.seq % every === 0) lines.push(JSON.stringify({ seq: event.seq, stateHash: stateHash(state) }));
  }
  lines.push(canonicalState(state));
  const validBytes = new TextEncoder().encode(text.slice(0, validLength)).length;
  lines.push(JSON.stringify({ events: events.length, validBytes, stateHash: stateHash(state) }));
  return lines.map((l) => l + "\n").join("");
}
