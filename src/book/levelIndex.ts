// PRICE-LEVEL INDEX (D45): where one side of the book keeps its levels, by price.
// Two implementations behind one interface; the book does not know which one it has.
//
//   SortedLevels (default)  sorted array of prices (best LAST) + Map price -> level.
//                           get/best O(1); add a level O(log L + L) (array insert); remove the best
//                           level O(1) (pop), any other O(log L + L).
//   TickLadder              array indexed by (price - lo) over a configured band [lo, hi], plus the
//                           index of the best occupied slot. get/add/remove O(1); when the best level
//                           empties, the next best is found by scanning slots towards worse prices
//                           (O(gap to the next level)). Prices outside the band go to a SortedLevels
//                           overflow, so any price still works.

import type { Price, Side } from "../domain/types.js";

export interface LevelIndex<L> {
  get(price: Price): L | undefined;
  /** Add a level that does not exist yet. */
  add(price: Price, level: L): void;
  /** Remove a level that exists. */
  delete(price: Price): void;
  /** Remove levels that exist, given best price first. All together they are one way through the prices, and not one for each (D89). */
  deleteAll(prices: readonly Price[]): void;
  best(): L | undefined;
  /** Visit levels best price first until `visit` returns false. */
  walk(visit: (price: Price, level: L) => boolean): void;
  readonly size: number;
}

export type LevelStructure = { readonly kind: "sorted" } | { readonly kind: "ladder"; readonly lo: Price; readonly hi: Price };

export function makeLevelIndex<L>(side: Side, s: LevelStructure): LevelIndex<L> {
  return s.kind === "sorted" ? new SortedLevels<L>(side) : new TickLadder<L>(side, s.lo, s.hi);
}

/** Prices of an index, best first (O(L)). */
export function pricesBestFirst<L>(ix: LevelIndex<L>): Price[] {
  const out: Price[] = [];
  ix.walk((p) => (out.push(p), true));
  return out;
}

export class SortedLevels<L> implements LevelIndex<L> {
  private readonly prices: Price[] = []; // best price LAST (bids ascending, asks descending)
  private readonly levels = new Map<Price, L>();
  constructor(private readonly side: Side) {}

  get size(): number {
    return this.prices.length;
  }
  get(price: Price): L | undefined {
    return this.levels.get(price);
  }
  add(price: Price, level: L): void {
    this.levels.set(price, level);
    this.prices.splice(this.insertIndex(price), 0, price);
  }
  delete(price: Price): void {
    this.levels.delete(price);
    const last = this.prices.length - 1;
    if (this.prices[last] === price) this.prices.pop(); // usual case: best level emptied
    else {
      const i = this.insertIndex(price);
      if (this.prices[i] !== price) throw new Error(`price level ${price} missing from sorted prices`);
      this.prices.splice(i, 1);
    }
  }
  deleteAll(gone: readonly Price[]): void {
    if (gone.length === 0) return;
    // From the worst of them on, the prices that stay move together.
    let from = this.insertIndex(gone[gone.length - 1] as Price);
    let to = from;
    for (let i = gone.length - 1; i >= 0; i--, from++) {
      const price = gone[i] as Price;
      for (; this.prices[from] !== price; from++) {
        if (from >= this.prices.length) throw new Error(`price level ${price} missing from sorted prices`);
        this.prices[to++] = this.prices[from] as Price;
      }
      this.levels.delete(price);
    }
    this.prices.splice(to, from - to); // the better ones stay, too
  }
  best(): L | undefined {
    const p = this.prices[this.prices.length - 1];
    return p === undefined ? undefined : this.levels.get(p);
  }
  bestPrice(): Price | undefined {
    return this.prices[this.prices.length - 1];
  }
  walk(visit: (price: Price, level: L) => boolean): void {
    for (let i = this.prices.length - 1; i >= 0; i--) {
      const p = this.prices[i] as Price;
      if (!visit(p, this.levels.get(p) as L)) return;
    }
  }

  /** true if price `a` is worse than `b` (comes before it in the array). */
  private before(a: number, b: number): boolean {
    return this.side === "Buy" ? a < b : a > b;
  }
  /** Binary search: first index whose price is not worse than `price`. */
  private insertIndex(price: number): number {
    let lo = 0;
    let hi = this.prices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.before(this.prices[mid] as number, price)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

export class TickLadder<L> implements LevelIndex<L> {
  private readonly slots: (L | undefined)[];
  private bestIdx = -1; // index of the best occupied slot, -1 if the band is empty
  private inBand = 0;
  private readonly overflow: SortedLevels<L>;

  constructor(
    private readonly side: Side,
    private readonly lo: Price,
    private readonly hi: Price,
  ) {
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < 1 || hi < lo) throw new Error(`bad ladder band [${lo}, ${hi}]`);
    this.slots = new Array<L | undefined>(hi - lo + 1).fill(undefined);
    this.overflow = new SortedLevels<L>(side);
  }

  get size(): number {
    return this.inBand + this.overflow.size;
  }
  /** Slots allocated for the band (memory check: always hi - lo + 1, whatever prices arrive). */
  get slotCount(): number {
    return this.slots.length;
  }
  private has(price: number): boolean {
    return price >= this.lo && price <= this.hi;
  }
  /** Is slot index a better than b? (bids: higher, asks: lower) */
  private better(a: number, b: number): boolean {
    return this.side === "Buy" ? a > b : a < b;
  }
  get(price: Price): L | undefined {
    return this.has(price) ? this.slots[price - this.lo] : this.overflow.get(price);
  }
  add(price: Price, level: L): void {
    if (!this.has(price)) return this.overflow.add(price, level);
    const i = price - this.lo;
    this.slots[i] = level;
    this.inBand++;
    if (this.bestIdx === -1 || this.better(i, this.bestIdx)) this.bestIdx = i;
  }
  delete(price: Price): void {
    if (!this.has(price)) return this.overflow.delete(price);
    const i = price - this.lo;
    if (this.slots[i] === undefined) throw new Error(`price level ${price} missing from the ladder`);
    this.slots[i] = undefined;
    this.inBand--;
    if (i !== this.bestIdx) return;
    // The best level emptied: scan towards worse prices for the next occupied slot.
    const step = this.side === "Buy" ? -1 : 1;
    let j = i + step;
    while (j >= 0 && j < this.slots.length && this.slots[j] === undefined) j += step;
    this.bestIdx = this.inBand === 0 ? -1 : j;
  }
  deleteAll(prices: readonly Price[]): void {
    for (const price of prices) if (this.has(price)) this.delete(price);
    this.overflow.deleteAll(prices.filter((price) => !this.has(price)));
  }
  /** Is price p better than the whole band (bids: above hi, asks: below lo)? Overflow prices are either that or worse than the band. */
  private aboveBand(p: number): boolean {
    return this.side === "Buy" ? p > this.hi : p < this.lo;
  }
  best(): L | undefined {
    const ob = this.overflow.bestPrice();
    if (ob !== undefined && this.aboveBand(ob)) return this.overflow.best();
    return this.bestIdx !== -1 ? this.slots[this.bestIdx] : this.overflow.best();
  }
  walk(visit: (price: Price, level: L) => boolean): void {
    // Overflow prices better than the band come first, then the band best-first, then the rest.
    let stopped = false;
    this.overflow.walk((p, l) => {
      if (!this.aboveBand(p)) return false;
      stopped = !visit(p, l);
      return !stopped;
    });
    if (stopped) return;
    if (this.bestIdx !== -1) {
      const step = this.side === "Buy" ? -1 : 1;
      for (let j = this.bestIdx; j >= 0 && j < this.slots.length; j += step) {
        const l = this.slots[j];
        if (l !== undefined && !visit((j + this.lo) as Price, l)) return;
      }
    }
    this.overflow.walk((p, l) => this.aboveBand(p) || visit(p, l));
  }
}
