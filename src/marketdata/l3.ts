// L3 (ORDER-LEVEL) MARKET-DATA FEED (D36): every resting order, by id, in FIFO order.
//
// Messages (contract), with their own gap-free `seq` (separate from the L2 feed's):
//   OrderAdded   { seq, eventSeq, orderId, side, price, qty }   appended at the TAIL of its level
//   OrderReduced { seq, eventSeq, orderId, qty }                 new remaining qty, keeps its place
//   OrderRemoved { seq, eventSeq, orderId }                      left the book (filled, cancelled, moved)
//   Trade        { seq, eventSeq, makerId, price, qty, aggressorSide }
// Per event: Trades first (fill order), then Removed, then Reduced, then Added. An order that moved
// (amend to a new price, or more qty) is Removed then Added, because it lost its place.
// Built from the book before and after each event, by order id - simple and obviously right.

import { pricesBestFirst, SortedLevels } from "../book/levelIndex.js";
import { commandSide, fillAggressor } from "../domain/aggressor.js";
import type { BookSnapshot } from "../domain/book.js";
import { assertNever, type OrderId, type Output, type Price, type Qty, type SeqNo, type SequencedEvent, type Side } from "../domain/types.js";
import type { L2Book } from "./feed.js";

export type OrderAdded = { readonly type: "OrderAdded"; readonly seq: number; readonly eventSeq: SeqNo; readonly orderId: OrderId; readonly side: Side; readonly price: Price; readonly qty: Qty };
export type OrderReduced = { readonly type: "OrderReduced"; readonly seq: number; readonly eventSeq: SeqNo; readonly orderId: OrderId; readonly qty: Qty };
export type OrderRemoved = { readonly type: "OrderRemoved"; readonly seq: number; readonly eventSeq: SeqNo; readonly orderId: OrderId };
export type L3Trade = { readonly type: "Trade"; readonly seq: number; readonly eventSeq: SeqNo; readonly makerId: OrderId; readonly price: Price; readonly qty: Qty; readonly aggressorSide: Side | "Auction" };
export type L3Message = OrderAdded | OrderReduced | OrderRemoved | L3Trade;

type Where = { readonly side: Side; readonly price: Price; readonly qty: number };

function byId(snap: BookSnapshot): Map<OrderId, Where> {
  const m = new Map<OrderId, Where>();
  for (const [side, levels] of [["Buy", snap.bids], ["Sell", snap.asks]] as const) {
    for (const l of levels) for (const o of l.orders) m.set(o.orderId, { side, price: l.price, qty: o.qty });
  }
  return m;
}

export class L3Publisher {
  private nextSeq = 1;

  publish(event: SequencedEvent, outputs: readonly Output[], before: BookSnapshot, after: BookSnapshot): L3Message[] {
    const msgs: L3Message[] = [];
    const eventSeq = event.seq;
    const cmd = event.command;
    const side = commandSide(cmd, outputs);
    for (const o of outputs) {
      if (o.type !== "Fill") continue;
      msgs.push({ type: "Trade", seq: this.nextSeq++, eventSeq, makerId: o.makerId, price: o.price, qty: o.qty, aggressorSide: fillAggressor(o, side, cmd.type) });
    }
    const was = byId(before);
    const now = byId(after);
    const removed: OrderId[] = [];
    const reduced: [OrderId, number][] = [];
    const added: [OrderId, Where][] = [];
    for (const [id, w] of was) {
      const n = now.get(id);
      if (n === undefined) removed.push(id);
      else if (n.side !== w.side || n.price !== w.price || n.qty > w.qty) {
        removed.push(id); // it moved: it lost its place and arrives again at the tail
        added.push([id, n]);
      } else if (n.qty < w.qty) reduced.push([id, n.qty]);
    }
    for (const [id, n] of now) if (!was.has(id)) added.push([id, n]);
    for (const id of removed) msgs.push({ type: "OrderRemoved", seq: this.nextSeq++, eventSeq, orderId: id });
    for (const [id, qty] of reduced) msgs.push({ type: "OrderReduced", seq: this.nextSeq++, eventSeq, orderId: id, qty: qty as Qty });
    for (const [id, n] of added) msgs.push({ type: "OrderAdded", seq: this.nextSeq++, eventSeq, orderId: id, side: n.side, price: n.price, qty: n.qty as Qty });
    return msgs;
  }
}

/** One resting order as the L3 client sees it (no participant: the public feed has none). */
export type L3Order = { readonly orderId: OrderId; readonly qty: Qty };
export type L3Book = {
  readonly bids: readonly { readonly price: Price; readonly orders: readonly L3Order[] }[];
  readonly asks: readonly { readonly price: Price; readonly orders: readonly L3Order[] }[];
};

/** Rebuilds the full order book (ids, FIFO order, qty) from L3 messages only. Goes stale on a gap. */
export class L3Client {
  private readonly orders = new Map<OrderId, Resting>();
  private readonly levels = { Buy: new SortedLevels<Level>("Buy"), Sell: new SortedLevels<Level>("Sell") };
  private lastSeq = 0;
  private gap: string | undefined;
  readonly trades: L3Trade[] = [];

  apply(msg: L3Message): { ok: true } | { ok: false; error: string } {
    if (this.gap !== undefined) return { ok: false, error: `stale: ${this.gap}` };
    if (msg.seq !== this.lastSeq + 1) {
      this.gap = `gap in L3 feed: expected seq ${this.lastSeq + 1}, got ${msg.seq}`;
      return { ok: false, error: this.gap };
    }
    this.lastSeq = msg.seq;
    switch (msg.type) {
      case "Trade":
        this.trades.push(msg);
        break;
      case "OrderAdded":
        this.remove(msg.orderId);
        this.add(msg.orderId, msg.side, msg.price, msg.qty);
        break;
      case "OrderReduced":
        this.reduce(msg.orderId, msg.qty);
        break;
      case "OrderRemoved":
        this.remove(msg.orderId);
        break;
      default:
        assertNever(msg);
    }
    return { ok: true };
  }

  isStale(): boolean {
    return this.gap !== undefined;
  }

  /** One order, if it is in the book. */
  order(id: OrderId): (L3Order & { readonly side: Side; readonly price: Price }) | undefined {
    const o = this.orders.get(id);
    return o === undefined ? undefined : { orderId: id, qty: o.qty, side: o.level.side, price: o.level.price };
  }

  /** The orders of one level, in arrival (FIFO) order. */
  ordersAt(side: Side, price: Price): L3Order[] {
    return [...(this.levels[side].get(price)?.queue ?? [])].map(([orderId, o]) => ({ orderId, qty: o.qty }));
  }

  /** Levels best price first, orders in arrival (FIFO) order. */
  book(): L3Book {
    const side = (s: Side) => pricesBestFirst(this.levels[s]).map((price) => ({ price, orders: this.ordersAt(s, price) }));
    return { bids: side("Buy"), asks: side("Sell") };
  }

  /** The L2 view of the L3 book (sum per level). */
  l2(): L2Book {
    const agg = (levels: L3Book["bids"]) => levels.map((l) => [l.price, l.orders.reduce((n, o) => n + o.qty, 0)] as const);
    const b = this.book();
    return { bids: agg(b.bids), asks: agg(b.asks) };
  }

  /** The best `n` levels of `l2()`, from totals that are kept up to date: does not visit the orders. */
  top(n: number): L2Book {
    const side = (s: Side) => {
      const out: [Price, number][] = [];
      this.levels[s].walk((price, level) => out.length < n && (out.push([price, level.total]), true));
      return out;
    };
    return { bids: side("Buy"), asks: side("Sell") };
  }

  private add(id: OrderId, side: Side, price: Price, qty: Qty): void {
    let level = this.levels[side].get(price);
    if (level === undefined) {
      level = { side, price, queue: new Map(), total: 0 };
      this.levels[side].add(price, level);
    }
    const o = { level, qty };
    level.queue.set(id, o);
    level.total += qty;
    this.orders.set(id, o);
  }

  private reduce(id: OrderId, qty: Qty): void {
    const o = this.orders.get(id);
    if (o === undefined) return; // an order this client never saw
    o.level.total += qty - o.qty;
    o.qty = qty; // keeps its place
  }

  private remove(id: OrderId): void {
    const o = this.orders.get(id);
    if (o === undefined) return;
    const { level } = o;
    this.orders.delete(id);
    level.queue.delete(id);
    level.total -= o.qty;
    if (level.queue.size === 0) this.levels[level.side].delete(level.price);
  }
}

type Resting = { readonly level: Level; qty: Qty };
/** `queue` is in arrival order, because a Map keeps insertion order. */
type Level = { readonly side: Side; readonly price: Price; readonly queue: Map<OrderId, Resting>; total: number };

/** The engine's snapshot in L3 form (participant and post-only flag dropped), to compare with L3Client.book(). */
export function toL3Book(snap: BookSnapshot): L3Book {
  const side = (levels: BookSnapshot["bids"]) => levels.map((l) => ({ price: l.price, orders: l.orders.map((o) => ({ orderId: o.orderId, qty: o.qty })) }));
  return { bids: side(snap.bids), asks: side(snap.asks) };
}
