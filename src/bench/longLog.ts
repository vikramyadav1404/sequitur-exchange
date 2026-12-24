// LONG LOGS FOR TESTS AND BENCHMARKS (D66). A mixed stream of commands without an end, and always the same one for a seed: new limit
// orders around one price, cancels of recent orders, and market orders. It keeps only the last few ids, so it can be as long as
// somebody likes.

import type { Command, OrderId, ParticipantId, Price, Qty, Ref, SeqNo, SequencedEvent, Side } from "../domain/types.js";
import { encodeEvent } from "../log/eventLog.js";
import type { FileSystem } from "../storage/fs.js";
import { PIECE } from "../storage/logFile.js";
import { prng } from "./workload.js";

export const TRADERS = 200;
const MID = 10_000;

export type LongOptions = { readonly seed?: number; readonly traders?: number };

/** Gives one command after the other. */
export function longStream({ seed = 1, traders = TRADERS }: LongOptions = {}): () => Command {
  const rand = prng(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1));
  const side = (): Side => (rand() < 0.5 ? "Buy" : "Sell");
  let last = 0;
  const order = () => ({ orderId: ++last as OrderId, participant: `trader-${int(1, traders)}` as ParticipantId, side: side(), qty: int(1, 10) as Qty });
  return () => {
    const kind = rand();
    if (kind < 0.62 || last === 0) return { type: "NewLimit", ...order(), price: int(MID - 50, MID + 50) as Price };
    if (kind < 0.92) return { type: "Cancel", orderId: int(Math.max(1, last - 40), last) as OrderId };
    return { type: "NewMarket", ...order() };
  };
}

/** Write a log with `count` such events. Every second one has a ref, as from a browser. */
export function writeLongLog(fs: FileSystem, path: string, count: number, options?: LongOptions): void {
  const next = longStream(options);
  fs.create(path);
  let piece = "";
  for (let seq = 1; seq <= count; seq++) {
    const event: SequencedEvent = { seq: seq as SeqNo, ts: seq, command: next(), ...(seq % 2 === 0 ? { ref: `r${seq}` as Ref } : {}) };
    piece += `${encodeEvent(event)}\n`;
    if (piece.length < PIECE && seq < count) continue;
    fs.append(path, piece);
    piece = "";
  }
}
