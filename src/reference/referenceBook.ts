// REFERENCE BOOK - the "obviously correct" oracle.
//
// It must NEVER be optimised. Its only job is to be so simple that it is clearly right,
// so the real book (src/book/orderBook.ts) can be tested against it.
// All resting orders live in one plain array. Every match re-sorts the opposite side.

import type { Book, BookSnapshot, LevelSnapshot } from "../domain/book.js";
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

type Taker = {
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly limit: Price | undefined;
  readonly stp: StpMode;
};

type Resting = {
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly price: Price;
  remaining: number; // > 0 while the order is in the array
  filled: number; // all that it has traded so far
  readonly arrival: number; // smaller = arrived earlier
  readonly postOnly: true | undefined;
};

export class ReferenceBook implements Book {
  private resting: Resting[] = [];
  private nextArrival = 0;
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
      case "Amend":
        return this.amend(cmd);
      default:
        return assertNever(cmd);
    }
  }

  private newOrder(cmd: NewOrder): Output[] {
    if (this.usedIds.has(cmd.orderId)) {
      return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.DuplicateOrderId }];
    }
    const limit = cmd.type === "NewMarket" ? undefined : cmd.price;

    // D28: post-only that would cross right now is rejected (id not burned).
    if (cmd.type === "NewLimit" && cmd.postOnly === true) {
      const maker = this.bestOpposite(cmd.side);
      if (maker !== undefined && crosses(cmd.side, cmd.price, maker.price)) {
        return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.PostOnlyWouldCross }];
      }
    }
    this.usedIds.add(cmd.orderId);
    const outputs: Output[] = [{ type: "Accepted", orderId: cmd.orderId }];
    const taker: Taker = { orderId: cmd.orderId, participant: cmd.participant, side: cmd.side, limit, stp: cmd.stp ?? DEFAULT_STP };

    // D27 + D30: FOK - try the whole match on a copy of the book; keep it only if every lot filled.
    if (cmd.type === "NewFOK") {
      const saved = this.resting.map((o) => ({ ...o }));
      const trial: Output[] = [];
      if (this.match(taker, cmd.qty, trial).filled < cmd.qty) {
        this.resting = saved;
        outputs.push({ type: "Cancelled", orderId: cmd.orderId, remainingQty: cmd.qty });
      } else {
        for (const o of trial) outputs.push(o);
      }
      return outputs;
    }

    const { remaining, filled } = this.match(taker, cmd.qty, outputs);
    if (remaining > 0) {
      if (cmd.type === "NewLimit") {
        this.resting.push({
          orderId: cmd.orderId,
          participant: cmd.participant,
          side: cmd.side,
          price: cmd.price,
          remaining,
          filled,
          arrival: this.nextArrival++,
          postOnly: cmd.postOnly,
        });
      } else {
        // D10, D27: market, IOC and FOK never rest; the unfilled part is cancelled.
        outputs.push({ type: "Cancelled", orderId: cmd.orderId, remainingQty: remaining as Qty });
      }
    }
    return outputs;
  }

  /** Match a taker against the best opposite order again and again. Same-participant makers: D30. */
  private match(t: Taker, qty: number, outputs: Output[]): { remaining: number; filled: number } {
    let remaining = qty;
    let filled = 0;
    while (remaining > 0) {
      const maker = this.bestOpposite(t.side);
      if (maker === undefined || !crosses(t.side, t.limit, maker.price)) break;

      if (isSelfMatch(t.participant, maker.participant)) {
        const removeMaker = () => (this.resting = this.resting.filter((o) => o !== maker));
        const makerQty = maker.remaining;
        if (t.stp === "CancelResting") {
          removeMaker();
          outputs.push({ type: "Cancelled", orderId: maker.orderId, remainingQty: makerQty as Qty, selfMatch: true });
          continue;
        }
        if (t.stp === "CancelAggressing") {
          outputs.push({ type: "Cancelled", orderId: t.orderId, remainingQty: remaining as Qty, selfMatch: true });
          return { remaining: 0, filled };
        }
        if (t.stp === "CancelBoth") {
          removeMaker();
          outputs.push({ type: "Cancelled", orderId: maker.orderId, remainingQty: makerQty as Qty, selfMatch: true });
          outputs.push({ type: "Cancelled", orderId: t.orderId, remainingQty: remaining as Qty, selfMatch: true });
          return { remaining: 0, filled };
        }
        // DecrementAndCancel: both lose the smaller qty; whichever reaches 0 is cancelled.
        const d = Math.min(makerQty, remaining);
        maker.remaining -= d;
        if (maker.remaining === 0) {
          removeMaker();
          outputs.push({ type: "Cancelled", orderId: maker.orderId, remainingQty: d as Qty, selfMatch: true });
        } else {
          outputs.push({ type: "Reduced", orderId: maker.orderId, by: d as Qty, remainingQty: maker.remaining as Qty });
        }
        remaining -= d;
        if (remaining === 0) {
          outputs.push({ type: "Cancelled", orderId: t.orderId, remainingQty: d as Qty, selfMatch: true });
          return { remaining: 0, filled };
        }
        outputs.push({ type: "Reduced", orderId: t.orderId, by: d as Qty, remainingQty: remaining as Qty });
        continue;
      }

      const fillQty = Math.min(remaining, maker.remaining);
      outputs.push({
        type: "Fill",
        makerId: maker.orderId,
        takerId: t.orderId,
        price: maker.price, // D7: trade at the maker's price
        qty: fillQty as Qty, // both values > 0, so the min is > 0
      });
      remaining -= fillQty;
      filled += fillQty;
      maker.remaining -= fillQty;
      maker.filled += fillQty;
      if (maker.remaining === 0) this.resting = this.resting.filter((o) => o !== maker);
    }
    return { remaining, filled };
  }

  /** D87: if the amend names the whole order, and that much is filled already, then the rest of the order is cancelled. */
  private wantsNoMore(cmd: Amend, order: Resting): Output[] | undefined {
    if (cmd.newTotalQty === undefined || cmd.newTotalQty > order.filled) return undefined;
    this.resting = this.resting.filter((o) => o !== order);
    return [{ type: "Cancelled", orderId: order.orderId, remainingQty: order.remaining as Qty, byAmend: true }];
  }

  /** The new quantity that should rest, and the answer. A whole order is what it has filled and what rests (D87). */
  private changed(cmd: Amend, order: Resting, price: Price): { qty: number; amended: Output } {
    if (cmd.newTotalQty === undefined) {
      const qty = cmd.newQty ?? order.remaining;
      return { qty, amended: { type: "Amended", orderId: order.orderId, side: order.side, price, qty: qty as Qty } };
    }
    const qty = cmd.newTotalQty - order.filled;
    return { qty, amended: { type: "Amended", orderId: order.orderId, side: order.side, price, qty: qty as Qty, filled: order.filled } };
  }

  /** D29: same price and no more qty -> change in place; otherwise remove it and let it arrive again. */
  private amend(cmd: Amend): Output[] {
    const order = this.resting.find((o) => o.orderId === cmd.orderId);
    if (order === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    const end = this.wantsNoMore(cmd, order);
    if (end !== undefined) return end;
    const price = cmd.newPrice ?? order.price;
    const { qty, amended } = this.changed(cmd, order, price);
    if (price === order.price && qty <= order.remaining) {
      order.remaining = qty;
      return [amended];
    }
    if (order.postOnly === true) {
      const maker = this.bestOpposite(order.side);
      if (maker !== undefined && crosses(order.side, price, maker.price)) {
        return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.PostOnlyWouldCross }];
      }
    }
    this.resting = this.resting.filter((o) => o !== order);
    const outputs: Output[] = [amended];
    const t: Taker = { orderId: order.orderId, participant: order.participant, side: order.side, limit: price, stp: DEFAULT_STP };
    const { remaining, filled } = this.match(t, qty, outputs);
    if (remaining > 0) {
      this.resting.push({ ...order, price, remaining, filled: order.filled + filled, arrival: this.nextArrival++ });
    }
    return outputs;
  }

  // ---------- closing auction (D43), written out plainly ----------

  reserveId(id: OrderId): boolean {
    if (this.usedIds.has(id)) return false;
    this.usedIds.add(id);
    return true;
  }

  auctionRest(cmd: NewLimit): Output[] {
    if (!this.reserveId(cmd.orderId)) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.DuplicateOrderId }];
    this.resting.push({ orderId: cmd.orderId, participant: cmd.participant, side: cmd.side, price: cmd.price, remaining: cmd.qty, filled: 0, arrival: this.nextArrival++, postOnly: undefined });
    return [{ type: "Accepted", orderId: cmd.orderId }];
  }

  auctionAmend(cmd: Amend): Output[] {
    const order = this.resting.find((o) => o.orderId === cmd.orderId);
    if (order === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    const end = this.wantsNoMore(cmd, order);
    if (end !== undefined) return end;
    const price = cmd.newPrice ?? order.price;
    const { qty, amended } = this.changed(cmd, order, price);
    if (price === order.price && qty <= order.remaining) order.remaining = qty;
    else {
      this.resting = this.resting.filter((o) => o !== order);
      this.resting.push({ ...order, price, remaining: qty, arrival: this.nextArrival++ });
    }
    return [amended];
  }

  auctionFill(id: OrderId, qty: number): void {
    const order = this.resting.find((o) => o.orderId === id);
    if (order === undefined) throw new Error(`auction fill of #${id}, which is not resting`);
    order.remaining -= qty;
    order.filled += qty;
    if (order.remaining === 0) this.resting = this.resting.filter((o) => o !== order);
  }

  /** Best order on the other side: best price first, then earliest arrival (D6). */
  private bestOpposite(takerSide: Side): Resting | undefined {
    const makerSide = opposite(takerSide);
    const sorted = this.resting
      .filter((o) => o.side === makerSide)
      .sort((a, b) => betterPriceFirst(makerSide, a, b) || a.arrival - b.arrival);
    return sorted[0];
  }

  private cancel(cmd: Cancel): Output[] {
    const order = this.resting.find((o) => o.orderId === cmd.orderId);
    if (order === undefined) return [{ type: "Rejected", orderId: cmd.orderId, reason: RejectReason.UnknownOrderId }];
    this.resting = this.resting.filter((o) => o !== order);
    return [{ type: "Cancelled", orderId: order.orderId, remainingQty: order.remaining as Qty }];
  }

  snapshot(): BookSnapshot {
    return { bids: this.levels("Buy"), asks: this.levels("Sell") };
  }

  /** What every resting order has filled, if it has: the same list as in the real book. */
  filledList(): [OrderId, number][] {
    return this.resting.filter((o) => o.filled > 0).map((o): [OrderId, number] => [o.orderId, o.filled]).sort(([a], [b]) => a - b);
  }

  private levels(side: Side): LevelSnapshot[] {
    const orders = this.resting
      .filter((o) => o.side === side)
      .sort((a, b) => betterPriceFirst(side, a, b) || a.arrival - b.arrival);
    const levels: LevelSnapshot[] = [];
    for (const o of orders) {
      const last = levels[levels.length - 1];
      const entry =
        o.postOnly === true
          ? { orderId: o.orderId, qty: o.remaining as Qty, participant: o.participant, postOnly: true as const }
          : { orderId: o.orderId, qty: o.remaining as Qty, participant: o.participant };
      if (last !== undefined && last.price === o.price) {
        (last.orders as (typeof entry)[]).push(entry);
      } else {
        levels.push({ price: o.price, orders: [entry] });
      }
    }
    return levels;
  }
}

/** Bids: higher price is better. Asks: lower price is better. */
function betterPriceFirst(side: Side, a: { price: Price }, b: { price: Price }): number {
  return side === "Buy" ? b.price - a.price : a.price - b.price;
}
