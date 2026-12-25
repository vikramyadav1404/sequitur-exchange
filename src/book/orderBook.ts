// REAL ORDER BOOK.
// Same Book interface, same outputs and same snapshots as src/reference/referenceBook.ts.
//
// Structure (D11):
//   per side:  a LevelIndex (src/book/levelIndex.ts, D45) maps price -> level and knows the best
//              level. Default: a sorted array of prices (best LAST) and a Map, so finding a level by
//              price is O(1) and removing the best one is a pop(). Option: a tick ladder.
//   per level: doubly linked FIFO queue of order nodes (head = oldest).
//   per book:  `byId` = Map orderId -> node, so cancel never scans the book.
//   per participant: a second list through the same nodes, so nobody looks through the book for his orders (D89).
// Empty levels are removed immediately, the ones of a mass cancel all together.
// Every node holds a LiveState (src/book/lifecycle.ts, D21): a finished order is never in the book.

import type { Book, BookSnapshot, LevelSnapshot, RestingOrder } from "../domain/book.js";
import { cancel as cancelState, fill as fillState, filledSoFar, resize, resting, type LiveState } from "./lifecycle.js";
import { makeLevelIndex, pricesBestFirst, type LevelIndex, type LevelStructure } from "./levelIndex.js";
import { Owners } from "./owners.js";
import {
  assertNever,
  crosses,
  DEFAULT_STP,
  isSelfMatch,
  leftAfter,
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
  ownPrev: OrderNode | null; // the same among all orders of its participant
  ownNext: OrderNode | null;
  readonly own: OwnOrders;
};

/** The resting orders of one participant, of both sides, in the order in which they got their places in the queues. */
type OwnOrders = {
  head: OrderNode | null; // the first one
  tail: OrderNode | null;
};

type Level = {
  readonly price: Price;
  head: OrderNode | null; // oldest
  tail: OrderNode | null; // newest
  totalQty: number;
};

type SideBook = {
  readonly levels: LevelIndex<Level>;
};

/** Plain-data view of the internals, used only by invariant tests. */
export type BookInternals = {
  readonly sides: Record<
    Side,
    {
      readonly prices: readonly Price[];
      /** What the level index itself reports (D45): its best level's price and its level count. */
      readonly indexBest: Price | undefined;
      readonly indexSize: number;
      readonly levels: readonly {
        readonly price: Price;
        readonly totalQty: number;
        readonly forward: readonly { orderId: OrderId; remaining: number; kind: LiveState["kind"]; filled: number }[];
        readonly backward: readonly OrderId[];
      }[];
    }
  >;
  readonly byId: readonly { orderId: OrderId; side: Side; price: Price; linked: boolean }[];
  readonly byOwner: readonly { who: ParticipantId; forward: readonly OrderId[]; backward: readonly OrderId[] }[];
};

export class OrderBook implements Book {
  private readonly bids: SideBook;
  private readonly asks: SideBook;
  /** `levels` picks the price-level structure (D45); every structure gives the same results. */
  constructor(private readonly structure: LevelStructure = { kind: "sorted" }) {
    this.bids = { levels: makeLevelIndex<Level>("Buy", structure) };
    this.asks = { levels: makeLevelIndex<Level>("Sell", structure) };
  }
  private readonly byId = new Map<OrderId, OrderNode>();
  private readonly byOwner = new Map<ParticipantId, OwnOrders>(); // whoever has an order in the book, and nobody else
  private largest = 0; // no order that rests here has more lots; it never gets smaller again
  private usedIds = new Owners(); // every id ever accepted (D8) -> its participant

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
    this.usedIds.add(cmd.orderId, cmd.participant);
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
    return [{ type: "Cancelled", orderId: cmd.orderId, remainingQty: this.takeOut(node) }];
  }

  /** Cancel what is left of an order. Returns how much that was. For `emptied` see `removeNode`. */
  private takeOut(node: OrderNode, emptied?: Price[]): Qty {
    const done = cancelState(node.state);
    node.level.totalQty -= done.cancelled;
    this.removeNode(node, emptied);
    return done.cancelled as Qty;
  }

  /** D88: cancel all orders of one participant, the buys and then the sells, each side in its priority order. */
  cancelAllOf(who: ParticipantId): Output[] {
    return this.cancelNodes((side) => this.nodesOf(who, side));
  }

  /** The same for everybody. */
  cancelEverybodys(): Output[] {
    return this.cancelNodes((side) => this.nodesOn(side));
  }

  /** Each order ends as if somebody had cancelled it alone. Only the prices at which nothing is left go together at the end (D89). */
  private cancelNodes(nodes: (side: Side) => readonly OrderNode[]): Output[] {
    const outputs: Output[] = [];
    for (const side of ["Buy", "Sell"] as const) {
      const emptied: Price[] = [];
      for (const node of nodes(side)) outputs.push({ type: "Cancelled", orderId: node.orderId, remainingQty: this.takeOut(node, emptied) });
      this.sideBook(side).levels.deleteAll(emptied);
    }
    return outputs;
  }

  /** All nodes of one side in priority order. */
  private nodesOn(side: Side): OrderNode[] {
    const nodes: OrderNode[] = [];
    this.sideBook(side).levels.walk((_price, level) => {
      for (let n = level.head; n !== null; n = n.next) nodes.push(n);
      return true;
    });
    return nodes;
  }

  /** The ones of one participant in the same order. */
  private nodesOf(who: ParticipantId, side: Side): OrderNode[] {
    const nodes: OrderNode[] = [];
    this.eachNodeOf(who, side, (n) => nodes.push(n));
    // At the same price his list has them in the order of the queue, and this sort does not change the order of equal ones.
    return nodes.sort((a, b) => (side === "Buy" ? b.price - a.price : a.price - b.price));
  }

  /** Visit the nodes of one participant on one side as they are in his list. This looks at nobody else's orders (D89). */
  private eachNodeOf(who: ParticipantId, side: Side, visit: (n: OrderNode) => void): void {
    for (let n = this.byOwner.get(who)?.head ?? null; n !== null; n = n.ownNext) if (n.side === side) visit(n);
  }

  /** D29, D87: change price and/or quantity of a resting order. */
  private amend(cmd: Amend): Output[] {
    const node = this.byId.get(cmd.orderId); // only live orders are in byId
    if (node === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    const oldQty = node.state.remaining;
    const price = cmd.newPrice ?? node.price;
    const qty = leftAfter(cmd, oldQty, filledSoFar(node.state));
    if (qty <= 0) return this.endByAmend(node);
    const amended = amendedTo(cmd, node, price, qty);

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

  /** D87: the order has filled all that an amend asks for. More would be more than its sender wants, so the rest is cancelled. */
  private endByAmend(node: OrderNode): Output[] {
    return [{ type: "Cancelled", orderId: node.orderId, remainingQty: this.takeOut(node), byAmend: true }];
  }

  // ---------- closing auction (D43): orders rest without matching; the engine uncrosses ----------

  /** Burn an id for an order that does not rest in the book (an at-auction order). False if already used. */
  reserveId(id: OrderId, participant: ParticipantId): boolean {
    if (this.usedIds.has(id)) return false;
    this.usedIds.add(id, participant);
    return true;
  }

  /** The same for `count` ids from `from` on. Throws if one of them is used. */
  reserveRange(from: OrderId, count: number, participant: ParticipantId): void {
    if (count > 0) this.usedIds.addRange(from, count, participant);
  }

  /** Add an auction limit order at the tail of its level WITHOUT matching (the book may become crossed). */
  auctionRest(cmd: NewLimit): Output[] {
    if (!this.reserveId(cmd.orderId, cmd.participant)) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.DuplicateOrderId }];
    this.addResting(cmd.orderId, cmd.participant, cmd.side, cmd.price, resting(cmd.qty), undefined);
    return [{ type: "Accepted", orderId: cmd.orderId }];
  }

  /** Amend during the auction: same rules as D29 and D87 for the quantity and the queue place, but never matches. */
  auctionAmend(cmd: Amend): Output[] {
    const node = this.byId.get(cmd.orderId);
    if (node === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    const oldQty = node.state.remaining;
    const price = cmd.newPrice ?? node.price;
    const qty = leftAfter(cmd, oldQty, filledSoFar(node.state));
    if (qty <= 0) return this.endByAmend(node);
    const amended = amendedTo(cmd, node, price, qty);
    if (price === node.price && qty <= oldQty) {
      node.level.totalQty -= oldQty - qty;
      node.state = resize(node.state, qty);
    } else {
      const { orderId, participant, side, state, postOnly } = node;
      node.level.totalQty -= oldQty;
      this.removeNode(node);
      this.addResting(orderId, participant, side, price, resize(state, qty), postOnly);
    }
    return [amended];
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

  /** Append a resting order at the tail of its level (creating the level if needed) and at the tail of its participant's orders. */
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
      sb.levels.add(price, level);
    }
    let own = this.byOwner.get(participant);
    if (own === undefined) this.byOwner.set(participant, (own = { head: null, tail: null }));
    const node: OrderNode = { orderId, participant, side, price, postOnly, state, prev: level.tail, next: null, level, ownPrev: own.tail, ownNext: null, own };
    if (level.tail === null) level.head = node;
    else level.tail.next = node;
    level.tail = node;
    if (own.tail === null) own.head = node;
    else own.tail.ownNext = node;
    own.tail = node;
    level.totalQty += state.remaining;
    this.largest = Math.max(this.largest, state.remaining);
    this.byId.set(orderId, node);
  }

  /**
   * Unlink a node from its level, from its participant's orders and from the id map. If the level became empty, drop it, or with `emptied` only
   * note its price there: then the caller drops all of them.
   */
  private removeNode(node: OrderNode, emptied?: Price[]): void {
    const { level, own } = node;
    if (node.prev === null) level.head = node.next;
    else node.prev.next = node.next;
    if (node.next === null) level.tail = node.prev;
    else node.next.prev = node.prev;
    node.prev = null;
    node.next = null;
    if (node.ownPrev === null) own.head = node.ownNext;
    else node.ownPrev.ownNext = node.ownNext;
    if (node.ownNext === null) own.tail = node.ownPrev;
    else node.ownNext.ownPrev = node.ownPrev;
    node.ownPrev = null;
    node.ownNext = null;
    if (own.head === null) this.byOwner.delete(node.participant);
    this.byId.delete(node.orderId);

    if (level.head !== null) return;
    if (emptied === undefined) this.sideBook(node.side).levels.delete(level.price);
    else emptied.push(level.price);
  }

  // ---------- views ----------

  snapshot(): BookSnapshot {
    return { bids: this.levelSnapshots(this.bids), asks: this.levelSnapshots(this.asks) };
  }

  /** Visit every resting order of one side: best price first, oldest order first. `filled` is what it had traded before. */
  eachOrder(side: Side, visit: (price: Price, order: RestingOrder, filled: number) => void): void {
    this.sideBook(side).levels.walk((price, level) => {
      for (let n = level.head; n !== null; n = n.next) visit(price, asResting(n), filledSoFar(n.state));
      return true;
    });
  }

  /** What is on offer at every price, best price first: the price, and all lots of its orders. O(levels), or less if only the first `most` are wanted. */
  totals(side: Side, most = Infinity): (readonly [Price, number])[] {
    const out: (readonly [Price, number])[] = [];
    this.sideBook(side).levels.walk((price, level) => out.push([price, level.totalQty]) < most);
    return out;
  }

  /** `sum` plus the lots that one participant has resting on one side, without the order `except`. */
  openQty(who: ParticipantId, side: Side, except: number | undefined, sum = 0): number {
    this.eachNodeOf(who, side, (n) => {
      if (n.orderId !== except) sum += n.state.remaining;
    });
    return sum;
  }

  private levelSnapshots(sb: SideBook): LevelSnapshot[] {
    const out: LevelSnapshot[] = [];
    sb.levels.walk((_price, level) => {
      const orders: RestingOrder[] = [];
      for (let n = level.head; n !== null; n = n.next) orders.push(asResting(n));
      out.push({ price: level.price, orders });
      return true;
    });
    return out;
  }

  /** The set of ids that were ever accepted, sorted (part of the state hash). */
  usedIdList(): OrderId[] {
    const out: OrderId[] = [];
    this.usedIds.each((id) => out.push(id));
    return out;
  }

  /** Visit every id that was ever accepted, in ascending order, with its participant. */
  eachId(visit: (id: OrderId, who: ParticipantId) => void): void {
    this.usedIds.each(visit);
  }

  /** The same ids as ranges: the first one, and how many. */
  eachRange(visit: (from: OrderId, count: number) => void): void {
    this.usedIds.eachRange(visit);
  }

  /** The largest id that was ever accepted; 0 if there is none. */
  largestId(): number {
    return this.usedIds.largest();
  }

  /** How many ids were ever accepted. */
  idCount(): number {
    return this.usedIds.size;
  }

  /** How many orders are resting. */
  restingCount(): number {
    return this.byId.size;
  }

  /** No resting order has more lots than this. */
  largestQty(): number {
    return this.largest;
  }

  /** Participant of any order ever accepted (also filled or cancelled ones). O(1). For checks outside the book (D32). */
  ownerOf(id: OrderId): ParticipantId | undefined {
    return this.usedIds.get(id);
  }

  /** Everybody who ever had an order accepted. */
  participants(): ReadonlySet<ParticipantId> {
    return this.usedIds.everybody();
  }

  /** A resting order's side, price, remaining qty and participant, or undefined. O(1). */
  restingOrder(id: OrderId): { side: Side; price: Price; qty: number; participant: ParticipantId } | undefined {
    const n = this.byId.get(id);
    return n === undefined ? undefined : { side: n.side, price: n.price, qty: n.state.remaining, participant: n.participant };
  }

  /** What a resting order has filled so far; 0 also if there is no such order. O(1). */
  filledOf(id: OrderId): number {
    const n = this.byId.get(id);
    return n === undefined ? 0 : filledSoFar(n.state);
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
    for (const [id, who] of parts.owners) book.usedIds.add(id, who);
    for (const l of parts.levels) for (const o of l.orders) book.restoreOrder(l.side, l.price, o, parts.filled.get(o.orderId) ?? 0);
    return book;
  }

  /** Put one saved order behind the others at its price. Its id has to be reserved. */
  restoreOrder(side: Side, price: Price, o: { orderId: OrderId; qty: number; participant: ParticipantId; postOnly: boolean }, filled: number): void {
    this.addResting(o.orderId, o.participant, side, price, resize(resting(o.qty as Qty), o.qty, filled), o.postOnly ? true : undefined);
  }

  /** Every used id with its participant, sorted by id (saved in snapshots so `ownerOf` survives a restore). */
  ownerList(): [OrderId, ParticipantId][] {
    const out: [OrderId, ParticipantId][] = [];
    this.usedIds.each((id, who) => out.push([id, who]));
    return out;
  }

  /** Filled-so-far of every resting order that has traded (saved in snapshots, D40). */
  filledList(): [OrderId, number][] {
    const out: [OrderId, number][] = [];
    for (const n of this.byId.values()) if (n.state.kind === "PartiallyFilled") out.push([n.orderId, n.state.filled]);
    return out.sort(([a], [b]) => a - b);
  }

  /** Deep copy. Same resting orders in the same FIFO order, same used ids. */
  clone(): OrderBook {
    const copy = new OrderBook(this.structure);
    copy.usedIds = this.usedIds.clone();
    for (const sb of [this.bids, this.asks]) {
      sb.levels.walk((_price, level) => {
        for (let n = level.head; n !== null; n = n.next) copy.addResting(n.orderId, n.participant, n.side, n.price, n.state, n.postOnly);
        return true;
      });
    }
    return copy;
  }

  internals(): BookInternals {
    const view = (sb: SideBook) => ({
      prices: pricesBestFirst(sb.levels).reverse(), // best LAST, as the invariant checker expects
      indexBest: sb.levels.best()?.price,
      indexSize: sb.levels.size,
      levels: pricesBestFirst(sb.levels).map((p) => {
        const l = sb.levels.get(p) as Level;
        const forward: { orderId: OrderId; remaining: number; kind: LiveState["kind"]; filled: number }[] = [];
        for (let n = l.head; n !== null; n = n.next) {
          forward.push({ orderId: n.orderId, remaining: n.state.remaining, kind: n.state.kind, filled: filledSoFar(n.state) });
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
      byOwner: [...this.byOwner].map(([who, own]) => {
        const forward: OrderId[] = [];
        for (let n = own.head; n !== null; n = n.ownNext) forward.push(n.orderId);
        const backward: OrderId[] = [];
        for (let n = own.tail; n !== null; n = n.ownPrev) backward.push(n.orderId);
        return { who, forward, backward };
      }),
    };
  }
}

// ---------- helpers ----------

/**
 * D27 + D30: can a FOK taker fill `qty` completely? Walks the other side in priority order without
 * changing anything. Orders of the taker's own participant don't count: under CancelResting they
 * would be cancelled and the taker walks on; under any other mode the taker would be cut short,
 * so the walk stops there. Reads only the orders it needs.
 */
function canFillCompletely(makers: SideBook, t: Taker, qty: number): boolean {
  let sum = 0;
  let enough = false;
  makers.levels.walk((p, level) => {
    if (!crosses(t.side, t.limit, p)) return false;
    for (let n = level.head; n !== null; n = n.next) {
      if (isSelfMatch(t.participant, n.participant)) {
        if (t.stp === "CancelResting") continue;
        return false; // the taker would be cut short here
      }
      sum += n.state.remaining;
      if (sum >= qty) {
        enough = true;
        return false;
      }
    }
    return true;
  });
  return enough;
}

const amendedTo = (cmd: Amend, n: OrderNode, price: Price, qty: number): Output => ({
  type: "Amended",
  orderId: n.orderId,
  side: n.side,
  price,
  qty: qty as Qty,
  ...(cmd.newTotalQty === undefined ? {} : { filled: filledSoFar(n.state) }), // what older logs give stays as it was
});

const asResting = (n: OrderNode): RestingOrder => ({
  orderId: n.orderId,
  qty: n.state.remaining as Qty,
  participant: n.participant,
  ...(n.postOnly === true ? { postOnly: true } : {}),
});

function bestLevel(sb: SideBook): Level | undefined {
  return sb.levels.best();
}
