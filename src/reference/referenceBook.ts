// REFERENCE BOOK — the "obviously correct" oracle.
//
// It must NEVER be optimised. Its only job is to be so simple that it is clearly right,
// so the real book (src/book/orderBook.ts) can be tested against it.
// All resting orders live in one plain array. Every match re-sorts the opposite side.

import type { Book, BookSnapshot, LevelSnapshot } from "../domain/book.js";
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

type Resting = {
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly price: Price;
  remaining: number; // > 0 while the order is in the array
  readonly arrival: number; // smaller = arrived earlier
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

    // D27: FOK - add up everything on the other side it could trade with; if short, do nothing.
    if (cmd.type === "NewFOK") {
      const reachable = this.resting
        .filter((o) => o.side === opposite(cmd.side) && crosses(cmd.side, cmd.price, o.price))
        .reduce((sum, o) => sum + o.remaining, 0);
      if (reachable < cmd.qty) {
        outputs.push({ type: "Cancelled", orderId: cmd.orderId, remainingQty: cmd.qty });
        return outputs;
      }
    }
    let remaining: number = cmd.qty;

    while (remaining > 0) {
      const maker = this.bestOpposite(cmd.side);
      if (maker === undefined || !crosses(cmd.side, limit, maker.price)) break;

      const fillQty = Math.min(remaining, maker.remaining);
      outputs.push({
        type: "Fill",
        makerId: maker.orderId,
        takerId: cmd.orderId,
        price: maker.price, // D7: trade at the maker's price
        qty: fillQty as Qty, // both values > 0, so the min is > 0
      });
      remaining -= fillQty;
      maker.remaining -= fillQty;
      if (maker.remaining === 0) this.resting = this.resting.filter((o) => o !== maker);
    }

    if (remaining > 0) {
      if (cmd.type === "NewLimit") {
        this.resting.push({
          orderId: cmd.orderId,
          participant: cmd.participant,
          side: cmd.side,
          price: cmd.price,
          remaining,
          arrival: this.nextArrival++,
        });
      } else {
        // D10, D27: market, IOC and FOK never rest; the unfilled part is cancelled.
        outputs.push({ type: "Cancelled", orderId: cmd.orderId, remainingQty: remaining as Qty });
      }
    }
    return outputs;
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

  private levels(side: Side): LevelSnapshot[] {
    const orders = this.resting
      .filter((o) => o.side === side)
      .sort((a, b) => betterPriceFirst(side, a, b) || a.arrival - b.arrival);
    const levels: LevelSnapshot[] = [];
    for (const o of orders) {
      const last = levels[levels.length - 1];
      const entry = { orderId: o.orderId, qty: o.remaining as Qty, participant: o.participant };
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
