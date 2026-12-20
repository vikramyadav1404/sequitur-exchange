// BENCHMARK WORKLOAD (D46): a seeded, reproducible command stream for `npm run bench`.
// Deterministic: same options => same commands (mulberry32 PRNG, no clock, no Math.random).
//
//   depth        price levels per side: bids live in [mid - depth, mid - 1], asks in [mid + 1, mid + depth]
//   cancelRatio  share of commands that cancel a (possibly already finished) earlier order
//   crossRatio   share of new orders priced to trade on arrival (taken from the non-cancel part)
//
// `prefill` builds the starting book (every level on both sides gets orders); `commands` is the
// measured stream that runs on top of it.

import type { Command, OrderId, ParticipantId, Price, Qty, Side } from "../domain/types.js";

export type WorkloadOptions = {
  readonly n: number;
  readonly depth: number;
  readonly cancelRatio: number;
  readonly crossRatio: number;
  readonly seed: number;
  /** Mid price; must leave room for `depth` levels below it. */
  readonly mid: number;
  /** Orders placed on each level while prefilling. */
  readonly perLevel: number;
};

export const DEFAULT_WORKLOAD: Omit<WorkloadOptions, "n" | "seed"> = { depth: 50, cancelRatio: 0.3, crossRatio: 0.1, mid: 10_000, perLevel: 4 };

export type Workload = { readonly prefill: readonly Command[]; readonly commands: readonly Command[] };

/** mulberry32: small seeded PRNG, floats in [0, 1). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeWorkload(o: WorkloadOptions): Workload {
  if (!(o.depth >= 1 && o.mid - o.depth >= 1)) throw new Error(`depth ${o.depth} does not fit below mid ${o.mid}`);
  if (!(o.cancelRatio >= 0 && o.cancelRatio <= 1 && o.crossRatio >= 0 && o.crossRatio <= 1)) throw new Error("ratios must be in [0, 1]");
  const rand = prng(o.seed);
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  const who = (id: number) => `B${id % 4}` as ParticipantId;
  const ids: number[] = [];
  let next = 1;
  const limit = (side: Side, price: number, qty: number): Command => {
    ids.push(next);
    const id = next++;
    return { type: "NewLimit", orderId: id as OrderId, participant: who(id), side, price: price as Price, qty: qty as Qty };
  };

  const prefill: Command[] = [];
  for (let d = o.depth; d >= 1; d--) {
    for (let k = 0; k < o.perLevel; k++) {
      prefill.push(limit("Buy", o.mid - d, int(1, 10)));
      prefill.push(limit("Sell", o.mid + d, int(1, 10)));
    }
  }

  const commands: Command[] = [];
  for (let i = 0; i < o.n; i++) {
    const r = rand();
    if (r < o.cancelRatio) {
      commands.push({ type: "Cancel", orderId: ids[int(0, ids.length - 1)] as OrderId });
      continue;
    }
    const side: Side = rand() < 0.5 ? "Buy" : "Sell";
    const sign = side === "Buy" ? 1 : -1;
    // passive: somewhere on its own side; crossing: up to a few levels into the other side
    const price = rand() < o.crossRatio ? o.mid + sign * int(1, Math.min(3, o.depth)) : o.mid - sign * int(1, o.depth);
    commands.push(limit(side, price, int(1, 10)));
  }
  return { prefill, commands };
}
