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
import { cancel as cancelState, fill as fillState, resting, type LiveState } from "./lifecycle.js";
import {
  assertNever,
  crosses,
  opposite,
  RejectReason,
  type Cancel,
  type Command,
  type NewOrder,
  type OrderId,
  type Output,
  type ParticipantId,
  type Price,
  type Qty,
  type Side,
} from "../domain/types.js";

type OrderNode = {
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly price: Price;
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
        readonly forward: readonly { orderId: OrderId; remaining: number }[];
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
  private readonly usedIds = new Set<OrderId>(); // every id ever accepted (D8)

  apply(cmd: Command): Output[] {
    switch (cmd.type) {
      case "NewLimit":
      case "NewMarket":
      case "NewIOC":
      case "NewFOK":
        return this.newOrder(cmd);
      case "Cancel":
        return this.cancel(cmd);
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
    this.usedIds.add(cmd.orderId);
    const outputs: Output[] = [{ type: "Accepted", orderId: cmd.orderId }];

    // D27: fill-or-kill checks the quantity it can reach BEFORE touching the book.
    if (cmd.type === "NewFOK" && !hasAtLeast(makers, cmd.side, cmd.price, cmd.qty)) {
      outputs.push({ type: "Cancelled", orderId: cmd.orderId, remainingQty: cmd.qty });
      return outputs;
    }
    let remaining: number = cmd.qty;

    while (remaining > 0) {
      const level = bestLevel(makers);
      if (level === undefined || !crosses(cmd.side, limit, level.price)) break;

      // A level in the book is never empty, so head exists.
      const maker = level.head as OrderNode;
      const fillQty = Math.min(remaining, maker.state.remaining);
      outputs.push({
        type: "Fill",
        makerId: maker.orderId,
        takerId: cmd.orderId,
        price: level.price, // D7: maker's price
        qty: fillQty as Qty,
      });
      remaining -= fillQty;
      level.totalQty -= fillQty;
      const next = fillState(maker.state, fillQty);
      if (next.kind === "Filled") this.removeNode(maker);
      else maker.state = next; // keeps its place in the queue (D6)
    }

    if (remaining > 0) {
      if (cmd.type === "NewLimit") {
        this.addResting(cmd.orderId, cmd.participant, cmd.side, cmd.price, resting(remaining));
      } else {
        // D10, D27: market, IOC and FOK never rest.
        outputs.push({ type: "Cancelled", orderId: cmd.orderId, remainingQty: remaining as Qty });
      }
    }
    return outputs;
  }

  private cancel(cmd: Cancel): Output[] {
    const node = this.byId.get(cmd.orderId); // only live orders are in byId
    if (node === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    const done = cancelState(node.state);
    node.level.totalQty -= done.cancelled;
    this.removeNode(node);
    return [{ type: "Cancelled", orderId: cmd.orderId, remainingQty: done.cancelled as Qty }];
  }

  // ---------- structure helpers ----------

  private sideBook(side: Side): SideBook {
    return side === "Buy" ? this.bids : this.asks;
  }

  /** Append a resting order at the tail of its level (creating the level if needed). */
  private addResting(orderId: OrderId, participant: ParticipantId, side: Side, price: Price, state: LiveState): void {
    const sb = this.sideBook(side);
    let level = sb.levels.get(price);
    if (level === undefined) {
      level = { price, head: null, tail: null, totalQty: 0 };
      sb.levels.set(price, level);
      sb.prices.splice(insertIndex(sb, price), 0, price);
    }
    const node: OrderNode = { orderId, participant, side, price, state, prev: level.tail, next: null, level };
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
        orders.push({ orderId: n.orderId, qty: n.state.remaining as Qty, participant: n.participant });
      }
      out.push({ price: level.price, orders });
    }
    return out;
  }

  /** The set of ids that were ever accepted, sorted (part of the state hash). */
  usedIdList(): OrderId[] {
    return [...this.usedIds].sort((a, b) => a - b);
  }

  /** Deep copy. Same resting orders in the same FIFO order, same used ids. */
  clone(): OrderBook {
    const copy = new OrderBook();
    for (const id of this.usedIds) copy.usedIds.add(id);
    for (const sb of [this.bids, this.asks]) {
      for (let i = sb.prices.length - 1; i >= 0; i--) {
        const level = sb.levels.get(sb.prices[i] as Price) as Level;
        for (let n = level.head; n !== null; n = n.next) copy.addResting(n.orderId, n.participant, n.side, n.price, n.state);
      }
    }
    return copy;
  }

  internals(): BookInternals {
    const view = (sb: SideBook) => ({
      prices: [...sb.prices],
      levels: [...sb.levels.values()].map((l) => {
        const forward: { orderId: OrderId; remaining: number }[] = [];
        for (let n = l.head; n !== null; n = n.next) forward.push({ orderId: n.orderId, remaining: n.state.remaining });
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

/** Is there at least `qty` resting on `makers` at prices a `takerSide` order limited to `limit` can trade with?
 *  Walks levels from the best one and stops as soon as it has enough, so it reads only the levels it needs. */
function hasAtLeast(makers: SideBook, takerSide: Side, limit: Price, qty: number): boolean {
  let sum = 0;
  for (let i = makers.prices.length - 1; i >= 0 && sum < qty; i--) {
    const p = makers.prices[i] as Price;
    if (!crosses(takerSide, limit, p)) break;
    sum += (makers.levels.get(p) as Level).totalQty;
  }
  return sum >= qty;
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
