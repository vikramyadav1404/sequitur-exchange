// REAL ORDER BOOK.
// Same Book interface, same outputs and same snapshots as src/reference/referenceBook.ts.
//
// Structure (D11):
//   per side:  `prices` = sorted array of active prices, BEST PRICE LAST
//              (bids ascending, asks descending), so the best level is prices[prices.length - 1]
//              and removing it is a pop().
//              `levels` = Map price -> Level, so finding a level by price is O(1).
//   per level: doubly linked FIFO queue of order nodes (head = oldest).
//   per book:  `byId` = Map orderId -> node, so cancel never scans the book.
// Empty levels are removed immediately.
// Every node holds a LiveState (src/book/lifecycle.ts, D21): a finished order is never in the book.

import type { Book, BookSnapshot, LevelSnapshot, RestingOrder } from "../domain/book.js";
import { cancel as cancelState, fill as fillState, resize, resting, type LiveState } from "./lifecycle.js";
import {
  assertNever,
  crosses,
  DEFAULT_STP,
  isSelfMatch,
  opposite,
  RejectReason,
  type Amend,
  type Cancel,
  type NewLimit,
  type Command,
  type NewOrder,
  type OrderId,
  type Output,
  type ParticipantId,
  type Price,
  type Qty,
  type Side,
  type StpMode,
} from "../domain/types.js";

/** The aggressing side of a match: a new order, or an amended order that lost its place. */
type Taker = {
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly limit: Price | undefined; // undefined = market
  readonly stp: StpMode;
};

type OrderNode = {
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly price: Price;
  readonly postOnly: true | undefined;
  state: LiveState; // only live states fit here, so a Filled/Cancelled order can't stay linked
  prev: OrderNode | null;
  next: OrderNode | null;
  readonly level: Level;
};

type Level = {
  readonly price: Price;
  head: OrderNode | null; // oldest
  tail: OrderNode | null; // newest
  totalQty: number;
};

type SideBook = {
  readonly side: Side;
  readonly prices: Price[]; // best price LAST
  readonly levels: Map<Price, Level>;
};

/** Plain-data view of the internals, used only by invariant tests. */
export type BookInternals = {
  readonly sides: Record<
    Side,
    {
      readonly prices: readonly Price[];
      readonly levels: readonly {
        readonly price: Price;
        readonly totalQty: number;
        readonly forward: readonly { orderId: OrderId; remaining: number; kind: LiveState["kind"]; filled: number }[];
        readonly backward: readonly OrderId[];
      }[];
    }
  >;
  readonly byId: readonly { orderId: OrderId; side: Side; price: Price; linked: boolean }[];
};

export class OrderBook implements Book {
  private readonly bids: SideBook = { side: "Buy", prices: [], levels: new Map() };
  private readonly asks: SideBook = { side: "Sell", prices: [], levels: new Map() };
  private readonly byId = new Map<OrderId, OrderNode>();
  private readonly usedIds = new Map<OrderId, ParticipantId>(); // every id ever accepted (D8) -> its participant

  apply(cmd: Command): Output[] {
    switch (cmd.type) {
      case "NewLimit":
      case "NewMarket":
      case "NewIOC":
      case "NewFOK":
        return this.newOrder(cmd);
      case "Cancel":
        return this.cancel(cmd);
      case "Amend":
        return this.amend(cmd);
      default:
        return assertNever(cmd);
    }
  }

  // ---------- matching ----------

  private newOrder(cmd: NewOrder): Output[] {
    if (this.usedIds.has(cmd.orderId)) {
      return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.DuplicateOrderId }];
    }
    const limit = cmd.type === "NewMarket" ? undefined : cmd.price;
    const makers = this.sideBook(opposite(cmd.side));

    // D28: a post-only order that would cross on arrival is rejected; its id is not burned.
    if (cmd.type === "NewLimit" && cmd.postOnly === true) {
      const best = bestLevel(makers);
      if (best !== undefined && crosses(cmd.side, cmd.price, best.price)) {
        return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.PostOnlyWouldCross }];
      }
    }
    this.usedIds.set(cmd.orderId, cmd.participant);
    const outputs: Output[] = [{ type: "Accepted", orderId: cmd.orderId }];
    const taker: Taker = { orderId: cmd.orderId, participant: cmd.participant, side: cmd.side, limit, stp: cmd.stp ?? DEFAULT_STP };

    // D27: fill-or-kill checks the quantity it can reach BEFORE touching the book.
    if (cmd.type === "NewFOK" && !canFillCompletely(makers, taker, cmd.qty)) {
      outputs.push({ type: "Cancelled", orderId: cmd.orderId, remainingQty: cmd.qty });
      return outputs;
    }
    const { remaining, filled } = this.sweep(taker, cmd.qty, outputs);

    if (remaining > 0) {
      if (cmd.type === "NewLimit") {
        // If it traded as a taker first, it rests as PartiallyFilled (BUG_DIARY B2).
        this.addResting(cmd.orderId, cmd.participant, cmd.side, cmd.price, resize(resting(cmd.qty), remaining, filled), cmd.postOnly);
      } else {
        // D10, D27: market, IOC and FOK never rest.
        outputs.push({ type: "Cancelled", orderId: cmd.orderId, remainingQty: remaining as Qty });
      }
    }
    return outputs;
  }

  /**
   * Match a taker against the other side: best price first, FIFO inside a level (D6), at the maker's
   * price (D7). A maker of the same participant is handled by self-match prevention (D30) instead.
   * Returns the taker's qty still open and how much of it filled. If STP cancelled the taker, its
   * Cancelled output is already pushed and `remaining` is 0.
   */
  private sweep(t: Taker, qty: number, outputs: Output[]): { remaining: number; filled: number } {
    const makers = this.sideBook(opposite(t.side));
    let remaining = qty;
    let filled = 0;
    while (remaining > 0) {
      const level = bestLevel(makers);
      if (level === undefined || !crosses(t.side, t.limit, level.price)) break;

      // A level in the book is never empty, so head exists.
      const maker = level.head as OrderNode;
      if (isSelfMatch(t.participant, maker.participant)) {
        remaining = this.selfMatch(t, remaining, maker, outputs);
        continue;
      }
      const fillQty = Math.min(remaining, maker.state.remaining);
      outputs.push({
        type: "Fill",
        makerId: maker.orderId,
        takerId: t.orderId,
        price: level.price, // D7: maker's price
        qty: fillQty as Qty,
      });
      remaining -= fillQty;
      filled += fillQty;
      level.totalQty -= fillQty;
      const next = fillState(maker.state, fillQty);
      if (next.kind === "Filled") this.removeNode(maker);
      else maker.state = next; // keeps its place in the queue (D6)
    }
    return { remaining, filled };
  }

  /** D30: the next maker belongs to the taker's participant. Returns the taker's new open qty. */
  private selfMatch(t: Taker, remaining: number, maker: OrderNode, outputs: Output[]): number {
    const cancelMaker = (): void => {
      const done = cancelState(maker.state);
      maker.level.totalQty -= done.cancelled;
      this.removeNode(maker);
      outputs.push({ type: "Cancelled", orderId: maker.orderId, remainingQty: done.cancelled as Qty, selfMatch: true });
    };
    const cancelTaker = (): number => {
      outputs.push({ type: "Cancelled", orderId: t.orderId, remainingQty: remaining as Qty, selfMatch: true });
      return 0;
    };
    switch (t.stp) {
      case "CancelResting":
        cancelMaker();
        return remaining; // the taker keeps walking the book
      case "CancelAggressing":
        return cancelTaker();
      case "CancelBoth":
        cancelMaker();
        return cancelTaker();
      case "DecrementAndCancel": {
        const m = maker.state.remaining;
        if (m === remaining) {
          cancelMaker();
          return cancelTaker();
        }
        if (m > remaining) {
          // the maker is bigger: it loses the taker's qty (and keeps its place), the taker is cancelled
          maker.state = resize(maker.state, m - remaining);
          maker.level.totalQty -= remaining;
          outputs.push({ type: "Reduced", orderId: maker.orderId, by: remaining as Qty, remainingQty: (m - remaining) as Qty });
          return cancelTaker();
        }
        // the taker is bigger: the maker is cancelled, the taker loses the maker's qty and keeps walking
        cancelMaker();
        outputs.push({ type: "Reduced", orderId: t.orderId, by: m as Qty, remainingQty: (remaining - m) as Qty });
        return remaining - m;
      }
      default:
        return assertNever(t.stp);
    }
  }

  private cancel(cmd: Cancel): Output[] {
    const node = this.byId.get(cmd.orderId); // only live orders are in byId
    if (node === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    const done = cancelState(node.state);
    node.level.totalQty -= done.cancelled;
    this.removeNode(node);
    return [{ type: "Cancelled", orderId: cmd.orderId, remainingQty: done.cancelled as Qty }];
  }

  /** D29: change price and/or remaining qty of a resting order. */
  private amend(cmd: Amend): Output[] {
    const node = this.byId.get(cmd.orderId); // only live orders are in byId
    if (node === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    const oldQty = node.state.remaining;
    const price = cmd.newPrice ?? node.price;
    const qty: number = cmd.newQty ?? oldQty;
    const amended: Output = { type: "Amended", orderId: node.orderId, side: node.side, price, qty: qty as Qty };

    if (price === node.price && qty <= oldQty) {
      // Same price, same or smaller qty: change in place, keep the queue place.
      node.level.totalQty -= oldQty - qty;
      node.state = resize(node.state, qty);
      return [amended];
    }
    if (node.postOnly === true) {
      const best = bestLevel(this.sideBook(opposite(node.side)));
      if (best !== undefined && crosses(node.side, price, best.price)) {
        return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.PostOnlyWouldCross }];
      }
    }
    // New price or more qty: leave the queue, then arrive again like a new limit order (same id).
    const { orderId, participant, side, state, postOnly } = node;
    node.level.totalQty -= oldQty;
    this.removeNode(node);
    const outputs: Output[] = [amended];
    const r = this.sweep({ orderId, participant, side, limit: price, stp: DEFAULT_STP }, qty, outputs);
    if (r.remaining > 0) this.addResting(orderId, participant, side, price, resize(state, r.remaining, r.filled), postOnly);
    return outputs;
  }

  // ---------- closing auction (D43): orders rest without matching; the engine uncrosses ----------

  /** Burn an id for an order that does not rest in the book (an at-auction order). False if already used. */
  reserveId(id: OrderId, participant: ParticipantId): boolean {
    if (this.usedIds.has(id)) return false;
    this.usedIds.set(id, participant);
    return true;
  }

  /** Add an auction limit order at the tail of its level WITHOUT matching (the book may become crossed). */
  auctionRest(cmd: NewLimit): Output[] {
    if (!this.reserveId(cmd.orderId, cmd.participant)) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.DuplicateOrderId }];
    this.addResting(cmd.orderId, cmd.participant, cmd.side, cmd.price, resting(cmd.qty), undefined);
    return [{ type: "Accepted", orderId: cmd.orderId }];
  }

  /** Amend during the auction: same rules as D29 for the queue place, but never matches. */
  auctionAmend(cmd: Amend): Output[] {
    const node = this.byId.get(cmd.orderId);
    if (node === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    const oldQty = node.state.remaining;
    const price = cmd.newPrice ?? node.price;
    const qty: number = cmd.newQty ?? oldQty;
    if (price === node.price && qty <= oldQty) {
      node.level.totalQty -= oldQty - qty;
      node.state = resize(node.state, qty);
    } else {
      const { orderId, participant, side, state, postOnly } = node;
      node.level.totalQty -= oldQty;
      this.removeNode(node);
      this.addResting(orderId, participant, side, price, resize(state, qty), postOnly);
    }
    return [{ type: "Amended", orderId: cmd.orderId, side: node.side, price, qty: qty as Qty }];
  }

  /** Take `qty` lots off a resting order in an uncross (it must be resting and have that much). */
  auctionFill(id: OrderId, qty: number): void {
    const node = this.byId.get(id);
    if (node === undefined) throw new Error(`auction fill of #${id}, which is not resting`);
    node.level.totalQty -= qty;
    const next = fillState(node.state, qty);
    if (next.kind === "Filled") this.removeNode(node);
    else node.state = next;
  }

  // ---------- structure helpers ----------

  private sideBook(side: Side): SideBook {
    return side === "Buy" ? this.bids : this.asks;
  }

  /** Append a resting order at the tail of its level (creating the level if needed). */
  private addResting(
    orderId: OrderId,
    participant: ParticipantId,
    side: Side,
    price: Price,
    state: LiveState,
    postOnly: true | undefined,
  ): void {
    const sb = this.sideBook(side);
    let level = sb.levels.get(price);
    if (level === undefined) {
      level = { price, head: null, tail: null, totalQty: 0 };
      sb.levels.set(price, level);
      sb.prices.splice(insertIndex(sb, price), 0, price);
    }
    const node: OrderNode = { orderId, participant, side, price, postOnly, state, prev: level.tail, next: null, level };
    if (level.tail === null) level.head = node;
    else level.tail.next = node;
    level.tail = node;
    level.totalQty += state.remaining;
    this.byId.set(orderId, node);
  }

  /** Unlink a node from its level and the id map; drop the level if it became empty. */
  private removeNode(node: OrderNode): void {
    const level = node.level;
    if (node.prev === null) level.head = node.next;
    else node.prev.next = node.next;
    if (node.next === null) level.tail = node.prev;
    else node.next.prev = node.prev;
    node.prev = null;
    node.next = null;
    this.byId.delete(node.orderId);

    if (level.head === null) {
      const sb = this.sideBook(node.side);
      sb.levels.delete(level.price);
      const last = sb.prices.length - 1;
      if (sb.prices[last] === level.price) sb.prices.pop(); // usual case: best level emptied
      else sb.prices.splice(findIndex(sb, level.price), 1);
    }
  }

  // ---------- views ----------

  snapshot(): BookSnapshot {
    return { bids: this.levelSnapshots(this.bids), asks: this.levelSnapshots(this.asks) };
  }

  private levelSnapshots(sb: SideBook): LevelSnapshot[] {
    const out: LevelSnapshot[] = [];
    for (let i = sb.prices.length - 1; i >= 0; i--) {
      const level = sb.levels.get(sb.prices[i] as Price) as Level;
      const orders: RestingOrder[] = [];
      for (let n = level.head; n !== null; n = n.next) {
        orders.push(
          n.postOnly === true
            ? { orderId: n.orderId, qty: n.state.remaining as Qty, participant: n.participant, postOnly: true }
            : { orderId: n.orderId, qty: n.state.remaining as Qty, participant: n.participant },
        );
      }
      out.push({ price: level.price, orders });
    }
    return out;
  }

  /** The set of ids that were ever accepted, sorted (part of the state hash). */
  usedIdList(): OrderId[] {
    return [...this.usedIds.keys()].sort((a, b) => a - b);
  }

  /** Participant of any order ever accepted (also filled or cancelled ones). O(1). For checks outside the book (D32). */
  ownerOf(id: OrderId): ParticipantId | undefined {
    return this.usedIds.get(id);
  }

  /** A resting order's side, price, remaining qty and participant, or undefined. O(1). */
  restingOrder(id: OrderId): { side: Side; price: Price; qty: number; participant: ParticipantId } | undefined {
    const n = this.byId.get(id);
    return n === undefined ? undefined : { side: n.side, price: n.price, qty: n.state.remaining, participant: n.participant };
  }

  /**
   * Rebuild a book from saved parts (a snapshot, D40): resting orders level by level in FIFO order,
   * every used id with its participant, and how much each resting order had filled already.
   */
  static restore(parts: {
    readonly levels: readonly { side: Side; price: Price; orders: readonly { orderId: OrderId; qty: number; participant: ParticipantId; postOnly: boolean }[] }[];
    readonly owners: readonly (readonly [OrderId, ParticipantId])[];
    readonly filled: ReadonlyMap<OrderId, number>;
  }): OrderBook {
    const book = new OrderBook();
    for (const [id, who] of parts.owners) book.usedIds.set(id, who);
    for (const l of parts.levels) {
      for (const o of l.orders) {
        const state = resize(resting(o.qty), o.qty, parts.filled.get(o.orderId) ?? 0);
        book.addResting(o.orderId, o.participant, l.side, l.price, state, o.postOnly ? true : undefined);
      }
    }
    return book;
  }

  /** Every used id with its participant, sorted by id (saved in snapshots so `ownerOf` survives a restore). */
  ownerList(): [OrderId, ParticipantId][] {
    return [...this.usedIds.entries()].sort(([a], [b]) => a - b);
  }

  /** Filled-so-far of every resting order that has traded (saved in snapshots, D40). */
  filledList(): [OrderId, number][] {
    const out: [OrderId, number][] = [];
    for (const n of this.byId.values()) if (n.state.kind === "PartiallyFilled") out.push([n.orderId, n.state.filled]);
    return out.sort(([a], [b]) => a - b);
  }

  /** Deep copy. Same resting orders in the same FIFO order, same used ids. */
  clone(): OrderBook {
    const copy = new OrderBook();
    for (const [id, who] of this.usedIds) copy.usedIds.set(id, who);
    for (const sb of [this.bids, this.asks]) {
      for (let i = sb.prices.length - 1; i >= 0; i--) {
        const level = sb.levels.get(sb.prices[i] as Price) as Level;
        for (let n = level.head; n !== null; n = n.next) copy.addResting(n.orderId, n.participant, n.side, n.price, n.state, n.postOnly);
      }
    }
    return copy;
  }

  internals(): BookInternals {
    const view = (sb: SideBook) => ({
      prices: [...sb.prices],
      levels: [...sb.levels.values()].map((l) => {
        const forward: { orderId: OrderId; remaining: number; kind: LiveState["kind"]; filled: number }[] = [];
        for (let n = l.head; n !== null; n = n.next) {
          const filled = n.state.kind === "Resting" ? 0 : n.state.filled;
          forward.push({ orderId: n.orderId, remaining: n.state.remaining, kind: n.state.kind, filled });
        }
        const backward: OrderId[] = [];
        for (let n = l.tail; n !== null; n = n.prev) backward.push(n.orderId);
        return { price: l.price, totalQty: l.totalQty, forward, backward };
      }),
    });
    return {
      sides: { Buy: view(this.bids), Sell: view(this.asks) },
      byId: [...this.byId.values()].map((n) => ({
        orderId: n.orderId,
        side: n.side,
        price: n.price,
        linked: this.sideBook(n.side).levels.get(n.price) === n.level,
      })),
    };
  }
}

// ---------- sorted-price helpers (best price LAST) ----------

/**
 * D27 + D30: can a FOK taker fill `qty` completely? Walks the other side in priority order without
 * changing anything. Orders of the taker's own participant don't count: under CancelResting they
 * would be cancelled and the taker walks on; under any other mode the taker would be cut short,
 * so the walk stops there. Reads only the orders it needs.
 */
function canFillCompletely(makers: SideBook, t: Taker, qty: number): boolean {
  let sum = 0;
  for (let i = makers.prices.length - 1; i >= 0; i--) {
    const p = makers.prices[i] as Price;
    if (!crosses(t.side, t.limit, p)) return false;
    for (let n = (makers.levels.get(p) as Level).head; n !== null; n = n.next) {
      if (isSelfMatch(t.participant, n.participant)) {
        if (t.stp === "CancelResting") continue;
        return false;
      }
      sum += n.state.remaining;
      if (sum >= qty) return true;
    }
  }
  return false;
}

function bestLevel(sb: SideBook): Level | undefined {
  const p = sb.prices[sb.prices.length - 1];
  return p === undefined ? undefined : sb.levels.get(p);
}

/** true if price `a` should come before price `b` in `sb.prices` (i.e. `a` is worse). */
function before(sb: SideBook, a: number, b: number): boolean {
  return sb.side === "Buy" ? a < b : a > b;
}

/** Binary search: first index whose price is not `before` the given price. */
function insertIndex(sb: SideBook, price: number): number {
  let lo = 0;
  let hi = sb.prices.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(sb, sb.prices[mid] as number, price)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findIndex(sb: SideBook, price: number): number {
  const i = insertIndex(sb, price);
  if (sb.prices[i] !== price) throw new Error(`price level ${price} missing from sorted prices`);
  return i;
}
