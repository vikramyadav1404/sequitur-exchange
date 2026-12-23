// Seeded random choices for the simulator (D48). Everything random in a run comes from one of these,
// so the same seed always gives the same run.

import { prng } from "../bench/workload.js";

export class Rand {
  private readonly next: () => number;

  constructor(seed: number) {
    this.next = prng(seed); // mulberry32
  }

  /** An integer from lo to hi, both included. */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  /** True `percent` times out of 100. */
  chance(percent: number): boolean {
    return this.int(1, 100) <= percent;
  }

  pick<T>(items: readonly T[]): T {
    return this.weighted(items.map((item) => [1, item] as const));
  }

  /** Pick an item with probability proportional to its weight (a weight of 0 is never picked). */
  weighted<T>(items: readonly (readonly [weight: number, item: T])[]): T {
    let left = this.int(1, items.reduce((sum, [weight]) => sum + weight, 0));
    for (const [weight, item] of items) {
      left -= weight;
      if (left <= 0) return item;
    }
    throw new Error("nothing to pick from");
  }
}
