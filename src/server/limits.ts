// HOW MUCH ONE CLIENT CAN TAKE (D76). The parts that src/server/http.ts puts together: a budget that fills up again, places that are
// counted for each client, and a queue for the answers that need much work. Nothing here knows HTTP or the market.

import { isIP } from "node:net";

/** Something that may happen `burst` times at once and `perSecond` times a second in the long run. */
export type Rate = { readonly burst: number; readonly perSecond: number };

/**
 * One budget for every key. A key that has not been used for as long as its budget needs to be full again is forgotten: a new
 * one would be the same. So the memory is bounded by how many clients can come in that time. If there are more than `most` at once, new
 * ones share a single budget.
 */
export class Budgets {
  private readonly left = new Map<string, { left: number; at: number }>();
  private readonly full: number; // ms

  constructor(
    private readonly rate: Rate,
    private readonly now: () => number,
    private readonly most = 10_000,
  ) {
    this.full = (rate.burst / rate.perSecond) * 1000;
  }

  /** Take one from the budget of `key`; false if there is none left. */
  take(key: string): boolean {
    const now = this.now();
    if (!this.left.has(key) && this.left.size >= this.most) this.forget(now);
    const mine = this.left.has(key) || this.left.size < this.most ? key : "";
    const b = this.left.get(mine) ?? { left: this.rate.burst, at: now };
    b.left = Math.min(this.rate.burst, b.left + (Math.max(0, now - b.at) * this.rate.perSecond) / 1000);
    b.at = now;
    this.left.set(mine, b);
    if (b.left < 1) return false;
    b.left -= 1;
    return true;
  }

  /** Give back what was taken for something that has not happened. */
  giveBack(key: string): void {
    const b = this.left.get(key) ?? this.left.get("");
    if (b !== undefined) b.left = Math.min(this.rate.burst, b.left + 1);
  }

  private forget(now: number): void {
    for (const [key, { at }] of this.left) if (now - at >= this.full) this.left.delete(key);
  }

  size(): number {
    return this.left.size;
  }
}

/** Places that are taken and given back, counted for each key. */
export class Places {
  private readonly taken = new Map<string, number>();

  constructor(private readonly most: number) {}

  /** Undefined if this key has all of its places. The result gives the place back; calling it again does nothing. */
  take(key: string): (() => void) | undefined {
    const n = this.taken.get(key) ?? 0;
    if (n >= this.most) return undefined;
    this.taken.set(key, n + 1);
    let mine = true;
    return () => {
      if (!mine) return;
      mine = false;
      const left = (this.taken.get(key) as number) - 1;
      if (left === 0) this.taken.delete(key);
      else this.taken.set(key, left);
    };
  }
}

/** Work that only `atOnce` may do at the same time. The others wait in line, as long as it is not longer than `inLine`. */
export class Queue {
  private busy = 0;
  private readonly line: (() => void)[] = [];

  constructor(
    private readonly atOnce: number,
    private readonly inLine: number,
  ) {}

  /** Resolves when it is the caller's turn, with the function that ends it. Undefined if the line is too long. */
  async enter(): Promise<(() => void) | undefined> {
    if (this.busy < this.atOnce) this.busy++;
    else if (this.line.length >= this.inLine) return undefined;
    else await new Promise<void>((turn) => this.line.push(turn)); // whoever leaves hands his place over
    let mine = true;
    return () => {
      if (!mine) return;
      mine = false;
      const next = this.line.shift();
      if (next === undefined) this.busy--;
      else setImmediate(next); // so that everything else that has come in the meantime gets its turn
    };
  }
}

/**
 * Who a request is from, as far as addresses can say it. An IPv6 customer gets at least a /64 network, so all addresses of one count as
 * one client.
 */
export function clientOf(address: string): string {
  const plain = address.replace(/%.*$/, "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  if (isIP(plain) !== 6) return plain;
  const [head = "", tail] = plain.toLowerCase().split("::");
  const groups = head === "" ? [] : head.split(":");
  const behind = tail === undefined || tail === "" ? 0 : tail.split(":").length + (tail.includes(".") ? 1 : 0);
  const all = tail === undefined ? groups : [...groups, ...Array.from({ length: Math.max(0, 8 - groups.length - behind) }, () => "0"), ...tail.split(":")];
  return `${all.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
