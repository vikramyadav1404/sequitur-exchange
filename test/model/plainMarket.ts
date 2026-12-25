// A THIRD MARKET, to check the other two against (D71). It is written from the sentences in SPEC.md and DECISIONS.md, not from the
// code in src/ or ocaml/, and it shares nothing with them: no import, no type, no helper. If it differs from them, one of the three is wrong, or
// a sentence can be read in two ways. Then SPEC.md decides, and never what the others do.
//
// It is as plain as possible and never fast. All numbers are bigint, so no sum is ever rounded. There is one list of resting orders
// and nothing is kept that can be counted: each question is answered by looking at all of them.

type N = bigint;
type Side = "Buy" | "Sell";
export type Json = string | number | bigint | boolean | null | readonly Json[] | { readonly [key: string]: Json };
type Message = Record<string, Json>;

type Order = { id: N; who: string; side: Side; price: N | null; lots: N; filled: N; postOnly: boolean };
type Limits = { maxOrderQty?: N; maxAbsPosition?: N };
type Config = Limits & { collarTicks?: N; overrides?: (Limits & { participant: string })[] };
type Command = {
  type: string; orderId: N; participant: string; side: Side; price?: N; qty: N; postOnly?: boolean; stp?: string;
  newPrice?: N; newQty?: N; newTotalQty?: N; config: Config; everybody?: boolean;
  to: string; referencePrice: N; bandPercent: N; seed: N; window: N;
};

const LARGEST = 2n ** 53n - 1n;
const min = (a: N, b: N): N => (a < b ? a : b);
const size = (a: N): N => (a < 0n ? -a : a);
const sum = (list: readonly N[]): N => list.reduce((a, b) => a + b, 0n);
const other = (side: Side): Side => (side === "Buy" ? "Sell" : "Buy");

/** D42: from which phase to which one. */
const AFTER: Record<string, readonly string[]> = {
  PreOpen: ["Continuous"],
  Continuous: ["AuctionInput", "Closed"],
  AuctionInput: ["AuctionNoCancel", "Closed"],
  AuctionNoCancel: ["AuctionRandomClose", "Closed"],
  AuctionRandomClose: ["Closed"],
  Closed: ["PreOpen"],
};

export class PlainMarket {
  private seq = 0n;
  private resting: Order[] = []; // in the order of their arrival
  private waiting: Order[] = []; // at-auction orders, in the order of their arrival
  private readonly used = new Map<N, string>(); // every id that was ever accepted, and whose it was
  private config: Config = {};
  private readonly positions = new Map<string, N>();
  private lastTrade: N | null = null;
  private phase = "Continuous";
  private reference = 0n;
  private band: [N, N] = [0n, 0n];
  private range: [N, N] | null = null; // for new limit orders since the end of the input stage
  private closeAt: N | null = null;
  private tellsFilled = false; // D87: since the first order that was amended by its whole quantity
  private halted: N | null = null; // D88: the event that has halted the market
  private readonly barred = new Map<string, N>(); // D92: who is disabled, and since which event
  private out: Message[] = [];

  /** One command as it is in the log. Returns the outputs. */
  step(command: Json): Message[] {
    const c = exact(command) as unknown as Command;
    this.seq++;
    this.out = [];
    // Before the event itself (D42). But nothing trades in a halted market, and a halt that comes now is before the close (D88).
    if (this.closeAt !== null && this.seq >= this.closeAt && this.halted === null && c.type !== "Halt") this.close();
    if (c.type === "ConfigSet") this.config = c.config;
    else if (c.type === "PhaseChange") this.changePhase(c);
    else if (c.type === "Halt") this.say({ type: "Halted", since: (this.halted ??= this.seq) });
    else if (c.type === "Resume") {
      this.say({ type: "Resumed", since: this.halted });
      this.halted = null;
    } else if (c.type === "CancelAll" || c.type === "OperatorCancel") this.cancelAll(c);
    else if (c.type === "Disable") {
      const who = c.participant as string;
      if (!this.barred.has(who)) this.barred.set(who, this.seq);
      this.say({ type: "Disabled", since: this.barred.get(who) as N });
      this.cancelAll(c);
    } else if (c.type === "Enable") {
      this.say({ type: "Enabled", since: this.barred.get(c.participant as string) ?? null });
      this.barred.delete(c.participant as string);
    }
    else {
      const problem = this.order(c);
      if (problem !== undefined) this.say({ type: "Rejected", orderId: c.orderId, reason: problem });
    }
    return this.out;
  }

  /** The state, with the same fields as the text of the state hash (D15, D34, D44). */
  state(): Json {
    const side = (s: Side) => {
      const levels: [N, Json[]][] = [];
      for (const o of this.queue(s)) {
        if (levels.at(-1)?.[0] !== o.price) levels.push([o.price as N, []]);
        levels.at(-1)?.[1].push([o.id, o.lots, o.who, ...(o.postOnly ? ["postOnly"] : [])]);
      }
      return levels;
    };
    const byName = <T extends readonly [string, ...unknown[]]>(rows: T[]) => rows.sort(([a], [b]) => (a < b ? -1 : 1));
    const auction = this.phase.startsWith("Auction");
    return {
      lastSeq: this.seq,
      bids: side("Buy"),
      asks: side("Sell"),
      usedIds: [...this.used.keys()].sort((a, b) => (a < b ? -1 : 1)),
      risk: {
        config: [
          this.config.collarTicks ?? null, this.config.maxOrderQty ?? null, this.config.maxAbsPosition ?? null,
          byName((this.config.overrides ?? []).map((o) => [o.participant, o.maxOrderQty ?? null, o.maxAbsPosition ?? null] as const)),
        ],
        positions: byName([...this.positions].filter(([, lots]) => lots !== 0n)),
        lastTradePrice: this.lastTrade,
      },
      phase: auction
        ? ["ClosingAuction", this.phase.slice("Auction".length), this.reference, this.band, this.range, this.closeAt, this.waiting.map((o) => [o.id, o.who, o.side, o.lots])]
        : [this.phase],
      ...(this.tellsFilled ? { filled: [...this.queue("Buy"), ...this.queue("Sell")].filter((o) => o.filled > 0n).map((o) => [o.id, o.filled]) } : {}),
      ...(this.halted === null ? {} : { halted: this.halted }),
      ...(this.barred.size === 0 ? {} : { disabled: byName([...this.barred]) }),
    };
  }

  private say(message: Message): void {
    this.out.push(message);
  }

  /** The orders of one side by priority: best price first, and at one price the one that came first (D6). */
  private queue(side: Side): Order[] {
    const better = (a: Order, b: Order): boolean => (side === "Buy" ? (a.price as N) > (b.price as N) : (a.price as N) < (b.price as N));
    const left = this.resting.filter((o) => o.side === side);
    const queue: Order[] = [];
    while (left.length > 0) {
      const next = left.find((o) => !left.some((p) => better(p, o))) as Order; // the first one to which none is better
      queue.push(next);
      left.splice(left.indexOf(next), 1);
    }
    return queue;
  }

  private leave(o: Order): void {
    this.resting = this.resting.filter((p) => p !== o);
  }

  // ---------- orders: returns why it is refused ----------

  private order(c: Command): string | undefined {
    if (this.halted !== null && c.type !== "Cancel") return "market halted"; // D88
    if (c.type !== "Cancel" && c.type !== "Amend" && this.barred.has(c.participant as string)) return "trader disabled"; // D92
    const auction = this.phase.startsWith("Auction");
    if (this.phase === "PreOpen" || this.phase === "Closed") return c.type === "Cancel" ? this.cancel(c) : "wrong phase";
    const all = c.newTotalQty; // D87: the whole order, with what it has filled. The rest of it is what may be left
    const o = c.type === "Amend" ? this.resting.find((p) => p.id === c.orderId) : undefined;
    const isDone = o !== undefined && all !== undefined && all <= o.filled;
    // D42: in the auction there is no IOC, no FOK and no post-only order, and after the input stage no cancel and no amend.
    if (auction) {
      if (c.type === "NewIOC" || c.type === "NewFOK" || c.postOnly === true) return "wrong phase";
      if ((c.type === "Cancel" || c.type === "Amend") && this.phase !== "AuctionInput") return "wrong phase";
      const [low, high] = this.range ?? this.band;
      const wanted = c.type === "Amend" ? c.newPrice : c.price;
      if (!isDone && wanted !== undefined && (wanted < low || wanted > high)) return "outside auction price limit";
    }
    if (c.type === "Cancel") return this.cancel(c);
    if (c.type === "Amend") {
      if (o === undefined) return "unknown orderId";
      if (isDone) return this.end(o);
      const lots = all === undefined ? (c.newQty ?? o.lots) : all - o.filled;
      const problem = this.risk(o.who, o.side, lots, c.newPrice, o, all) ?? this.amend(o, c.newPrice ?? (o.price as N), lots, auction, all !== undefined);
      if (problem === undefined && all !== undefined) this.tellsFilled = true;
      return problem;
    }
    return this.risk(c.participant, c.side, c.qty, c.price, undefined) ?? this.newOrder(c, auction);
  }

  /** D32. `instead`: the order that this one takes the place of, in an amend. `all`: the whole order, if the amend names it (D87). */
  private risk(who: string, side: Side, lots: N, price: N | undefined, instead: Order | undefined, all = lots): string | undefined {
    const own = this.config.overrides?.find((o) => o.participant === who);
    const most = own?.maxOrderQty ?? this.config.maxOrderQty;
    if (most !== undefined && all > most) return "risk: order qty above limit";
    const collar = this.config.collarTicks;
    if (collar !== undefined && price !== undefined && this.lastTrade !== null && size(price - this.lastTrade) > collar) return "risk: price outside collar";
    const max = own?.maxAbsPosition ?? this.config.maxAbsPosition ?? 2n ** 53n - 1n; // D74
    const position = this.positions.get(who) ?? 0n;
    const open = sum([...this.resting, ...this.waiting].filter((o) => o.who === who && o.side === side && o !== instead).map((o) => o.lots));
    const allowed = side === "Buy" ? position + open + lots <= max : position - open - lots >= -max;
    return allowed ? undefined : "risk: position limit";
  }

  private newOrder(c: Command, auction: boolean): string | undefined {
    if (this.used.has(c.orderId)) return "duplicate orderId";
    const o: Order = { id: c.orderId, who: c.participant, side: c.side, price: c.price ?? null, lots: c.qty, filled: 0n, postOnly: c.postOnly === true };
    if (o.postOnly && this.wouldTrade(o)) return "post-only would cross"; // D28: its id stays free
    this.used.set(o.id, o.who);
    this.say({ type: "Accepted", orderId: o.id });
    if (auction) {
      (o.price === null ? this.waiting : this.resting).push(o);
      return undefined;
    }
    const mode = c.stp ?? "CancelResting"; // D30
    if (c.type === "NewFOK" && this.reachable(o, mode) < o.lots) {
      this.say({ type: "Cancelled", orderId: o.id, remainingQty: o.lots });
      return undefined;
    }
    this.trade(o, mode);
    if (o.lots === 0n) return undefined;
    if (c.type === "NewLimit") this.resting.push(o);
    else this.say({ type: "Cancelled", orderId: o.id, remainingQty: o.lots });
    return undefined;
  }

  /** D87: it has filled all that the amend asks for. */
  private end(o: Order): undefined {
    this.leave(o);
    this.say({ type: "Cancelled", orderId: o.id, remainingQty: o.lots, byAmend: true });
    this.tellsFilled = true;
  }

  /** D29. */
  private amend(o: Order, price: N, lots: N, auction: boolean, tells: boolean): string | undefined {
    const keepsPlace = price === o.price && lots <= o.lots;
    const changed: Order = { ...o, price, lots };
    if (!keepsPlace && !auction && o.postOnly && this.wouldTrade(changed)) return "post-only would cross";
    this.say({ type: "Amended", orderId: o.id, side: o.side, price, qty: lots, ...(tells ? { filled: o.filled } : {}) });
    if (keepsPlace) {
      o.lots = lots;
      return undefined;
    }
    this.leave(o);
    if (!auction) this.trade(changed, "CancelResting");
    if (changed.lots > 0n) this.resting.push(changed);
    return undefined;
  }

  private cancel(c: Command): string | undefined {
    const o = [...this.resting, ...this.waiting].find((p) => p.id === c.orderId);
    if (o === undefined) return "unknown orderId";
    this.takeBack(o);
    return undefined;
  }
  private takeBack(o: Order): void {
    this.leave(o);
    this.waiting = this.waiting.filter((p) => p !== o);
    this.say({ type: "Cancelled", orderId: o.id, remainingQty: o.lots });
  }

  /** D88: the buys as they stand in the book, then the sells, then the at-auction orders as they came. A participant can only do it where he can cancel. */
  private cancelAll(c: Command): void {
    if (c.type === "CancelAll" && (this.phase === "AuctionNoCancel" || this.phase === "AuctionRandomClose")) {
      this.say({ type: "CancelAllRejected", reason: "wrong phase" });
      return;
    }
    const open = [...this.queue("Buy"), ...this.queue("Sell"), ...this.waiting].filter((o) => c.everybody === true || o.who === c.participant);
    for (const o of open) this.takeBack(o);
    this.say({ type: "AllCancelled", orders: BigInt(open.length) });
  }

  // ---------- trading ----------

  /** The orders on the other side at prices that this order accepts, best first. An order without a price accepts all. */
  private partners(o: Order): Order[] {
    return this.queue(other(o.side)).filter((p) => o.price === null || (o.side === "Buy" ? (p.price as N) <= o.price : (p.price as N) >= o.price));
  }
  private wouldTrade(o: Order): boolean {
    return this.partners(o).length > 0;
  }
  /** D30: two orders of the same trader do not trade, except for "legacy", which stands for traders that nobody knows. */
  private same(a: Order, b: Order): boolean {
    return a.who === b.who && a.who !== "legacy";
  }

  /** D27, D30: the lots that a fill-or-kill order could get. Under every mode but CancelResting an own order ends its way. */
  private reachable(o: Order, mode: string): N {
    const partners = this.partners(o);
    const wall = mode === "CancelResting" ? -1 : partners.findIndex((p) => this.same(o, p));
    return sum((wall === -1 ? partners : partners.slice(0, wall)).filter((p) => !this.same(o, p)).map((p) => p.lots));
  }

  private trade(o: Order, mode: string): void {
    while (o.lots > 0n) {
      const partner = this.partners(o)[0];
      if (partner === undefined) return;
      if (!this.same(o, partner)) this.fill(partner, o, partner.price as N, min(o.lots, partner.lots), false); // D7: at the price of the resting one
      else this.preventSelfMatch(o, partner, mode);
    }
  }

  /** D30. The four modes, each for itself. */
  private preventSelfMatch(o: Order, partner: Order, mode: string): void {
    const drop = (x: Order): void => {
      this.say({ type: "Cancelled", orderId: x.id, remainingQty: x.lots, selfMatch: true });
      x.lots = 0n;
      this.leave(x);
    };
    if (mode === "CancelResting") drop(partner);
    if (mode === "CancelAggressing") drop(o);
    if (mode === "CancelBoth") {
      drop(partner);
      drop(o);
    }
    if (mode === "DecrementAndCancel") {
      const by = min(o.lots, partner.lots);
      for (const x of [partner, o]) {
        if (x.lots === by) drop(x);
        else {
          x.lots -= by;
          this.say({ type: "Reduced", orderId: x.id, by, remainingQty: x.lots });
        }
      }
    }
  }

  private fill(maker: Order, taker: Order, price: N, lots: N, auction: boolean): void {
    this.say({ type: "Fill", makerId: maker.id, takerId: taker.id, price, qty: lots, ...(auction ? { auction: true } : {}) });
    for (const o of [maker, taker]) {
      o.lots -= lots;
      o.filled = min(LARGEST, o.filled + lots); // no quantity is larger than that
      this.positions.set(o.who, (this.positions.get(o.who) ?? 0n) + (o.side === "Buy" ? lots : -lots));
      if (o.lots === 0n) this.leave(o);
    }
    this.lastTrade = price;
  }

  // ---------- phases and the closing auction ----------

  private changePhase(c: Command): void {
    if (!(AFTER[this.phase] as readonly string[]).includes(c.to)) {
      this.say({ type: "PhaseChangeRejected", from: this.phase, to: c.to });
      return;
    }
    if (c.to === "Closed" && this.phase.startsWith("Auction")) {
      if (this.halted !== null && this.uncross().volume > 0n) this.say({ type: "PhaseChangeRejected", from: this.phase, to: c.to, halted: true }); // D88
      else this.close();
      return;
    }
    if (c.to === "AuctionInput") {
      // D42: X percent around the reference price, rounded inwards, and only prices that exist.
      this.reference = c.referencePrice;
      const low = this.reference * (100n - c.bandPercent);
      this.band = [low / 100n + (low % 100n === 0n ? 0n : 1n), (this.reference * (100n + c.bandPercent)) / 100n];
      if (this.band[0] < 1n) this.band[0] = 1n;
      if (this.band[1] > LARGEST) this.band[1] = LARGEST;
    }
    if (c.to === "AuctionNoCancel") {
      const [bid, ask] = [this.queue("Buy")[0]?.price, this.queue("Sell")[0]?.price];
      this.range = bid === undefined || ask === undefined ? this.band : [min(bid as N, ask as N), bid as N + (ask as N) - min(bid as N, ask as N)];
    }
    if (c.to === "AuctionRandomClose") this.closeAt = this.seq + 1n + (firstRandom(c.seed) % c.window);
    this.phase = c.to;
    this.say({ type: "PhaseChanged", phase: c.to });
  }

  /** D43: the price of the auction, how much trades at it, and all orders by priority. */
  private uncross(): { price: N; volume: N; buys: Order[]; sells: Order[]; takes: (o: Order, p: N) => boolean } {
    const all = (side: Side) => [...this.waiting.filter((o) => o.side === side), ...this.queue(side)];
    const [buys, sells] = [all("Buy"), all("Sell")];
    const takes = (o: Order, p: N): boolean => o.price === null || (o.side === "Buy" ? o.price >= p : o.price <= p);
    const at = (p: N) => {
      const [demand, supply] = [sum(buys.filter((o) => takes(o, p)).map((o) => o.lots)), sum(sells.filter((o) => takes(o, p)).map((o) => o.lots))];
      return { price: p, volume: min(demand, supply), surplus: demand - supply };
    };
    const candidates = [this.reference, ...[...buys, ...sells].flatMap((o) => (o.price === null ? [] : [o.price]))].map(at);
    let best = candidates.filter((x) => candidates.every((y) => y.volume <= x.volume)); // (1) the most lots
    best = best.filter((x) => best.every((y) => size(x.surplus) <= size(y.surplus))); // (2) the smallest surplus
    const last = (rule: (x: N, y: N) => boolean) => best.find((x) => best.every((y) => !rule(y.price, x.price)))?.price as N;
    const distance = (p: N) => size(p - this.reference);
    const price = best.every((x) => x.surplus > 0n) ? last((y, x) => y > x) // (3) too many buyers everywhere: the highest price
      : best.every((x) => x.surplus < 0n) ? last((y, x) => y < x) //                 too many sellers everywhere: the lowest
        : last((y, x) => distance(y) < distance(x) || (distance(y) === distance(x) && y < x)); // (4) the closest to the reference price
    return { price, volume: at(price).volume, buys, sells, takes };
  }

  /** D43. */
  private close(): void {
    const { price, volume, buys, sells, takes } = this.uncross();
    this.say({ type: "Uncrossed", price: volume === 0n ? null : price, volume });
    let left = volume;
    while (left > 0n) {
      const [buy, sell] = [buys, sells].map((l) => l.find((o) => o.lots > 0n && takes(o, price)) as Order) as [Order, Order];
      const lots = min(buy.lots, sell.lots);
      this.fill(sell, buy, price, lots, true);
      left -= lots;
    }
    for (const o of this.waiting) if (o.lots > 0n) this.say({ type: "Cancelled", orderId: o.id, remainingQty: o.lots });
    [this.waiting, this.range, this.closeAt, this.phase] = [[], null, null, "Closed"];
    this.say({ type: "PhaseChanged", phase: "Closed" });
  }
}

/** The first number of mulberry32 for a seed, with 32 bits. */
function firstRandom(seed: N): N {
  const bits = (x: N): N => BigInt.asUintN(32, x);
  let t = bits(seed + 0x6d2b79f5n);
  t = bits((t ^ (t >> 15n)) * (t | 1n));
  t ^= bits(t + bits((t ^ (t >> 7n)) * (t | 61n)));
  return bits(t ^ (t >> 14n));
}

/** The same value with a bigint for every number, so that it can be compared with what the model says. */
export function exact(x: unknown): Json {
  if (typeof x === "number") return BigInt(x);
  if (Array.isArray(x)) return x.map(exact);
  if (typeof x === "object" && x !== null) return Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).map(([k, v]) => [k, exact(v)]));
  return x as Json;
}
