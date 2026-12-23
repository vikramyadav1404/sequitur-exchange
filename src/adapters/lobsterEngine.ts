// WOULD OUR ENGINE HAVE FILLED THE SAME ORDERS? (D53, optional: `npm run lobster -- ... --engine`)
//
// The rebuilt order-level feed is replayed as commands to the project's own OrderBook: a new order as a limit
// order, a cancel as a cancel, a partial cancel as an amend, and an execution as an immediate-or-cancel order
// from the other side with the recorded size and price. The book then picks a resting order by its own rules
// (best price, then first come) and that choice is compared with the recorded one.
// This only reports. The engine is not changed to fit the data; after a difference it starts again from the
// recorded book, so one difference does not cause others. A difference is not always a mistake: the record
// does not show rules that depend on the trader (self-match prevention) or on hidden orders. It also does not show
// where in the queue the unknown part of a level is. The rebuild puts it first, so executions where our engine
// picks that part are counted apart, without examples.

import { OrderBook } from "../book/orderBook.js";
import { assertNever, LEGACY_PARTICIPANT, orderId, type OrderId, type Price, type Qty, type Side } from "../domain/types.js";
import type { L3Client, L3Message, L3Trade } from "../marketdata/l3.js";
import { FIRST_RESERVED_ID } from "./lobster.js";

const FIRST_TAKER_ID = FIRST_RESERVED_ID + 2 ** 51; // far away from the unknown orders of the rebuild
const EXAMPLES = 5;

export class EngineCheck {
  same = 0; // executions where the engine picked the recorded order
  sameUnknown = 0; // ... where that order was the unknown part of its level
  different = 0;
  differentUnknown = 0; // ... where our engine picked the unknown part of the level
  notCompared = 0; // executions while the recorded book was crossed
  readonly examples: string[] = [];
  /** Undefined while our engine can't follow: after a difference, or as long as the recorded book is crossed. */
  private book: OrderBook | undefined = new OrderBook();
  private nextTaker = FIRST_TAKER_ID;

  /** Every message of the rebuilt feed, in order. */
  take(m: L3Message): void {
    switch (m.type) {
      case "OrderAdded":
        if (this.book !== undefined && !rests(this.book, m.orderId, m.side, m.price, m.qty)) this.book = undefined;
        break;
      case "OrderReduced":
        // After a trade the engine has already done this; then the qty is the same and nothing changes.
        this.book?.apply({ type: "Amend", orderId: m.orderId, newQty: m.qty });
        break;
      case "OrderRemoved":
        this.book?.apply({ type: "Cancel", orderId: m.orderId }); // refused if the trade already used it up
        break;
      case "Trade":
        if (this.book === undefined) this.notCompared++;
        else this.execute(this.book, m);
        break;
      default:
        assertNever(m);
    }
  }

  /** At the end of a row: if the engine lost track, start again from the recorded book. */
  endOfRow(client: L3Client): void {
    if (this.book !== undefined) return;
    const book = new OrderBook();
    const { bids, asks } = client.book();
    const all = [...bids.map((l) => ["Buy", l] as const), ...asks.map((l) => ["Sell", l] as const)];
    if (all.every(([side, l]) => l.orders.every((o) => rests(book, o.orderId, side, l.price, o.qty)))) this.book = book;
  }

  show(): string {
    return [
      `executions:            ${this.same + this.different + this.notCompared}`,
      `  same order filled:   ${this.same}, ${this.sameUnknown} of them an order that the file never introduced`,
      `  another order:       ${this.different}, in ${this.differentUnknown} of them our engine picks one that the file never introduced`,
      ...this.examples.map((e) => `    ${e}`),
      ...(this.notCompared === 0 ? [] : [`  not compared:        ${this.notCompared}, because the recorded book was crossed`]),
    ].join("\n");
  }

  private execute(book: OrderBook, m: L3Trade): void {
    if (m.aggressorSide === "Auction") return; // the rebuild makes no auction trades
    const taker = orderId(this.nextTaker++);
    if (!taker.ok) throw new Error(taker.error); // would need 2^51 executions
    const outputs = book.apply({ type: "NewIOC", orderId: taker.value, participant: LEGACY_PARTICIPANT, side: m.aggressorSide, price: m.price, qty: m.qty });
    const fills = outputs.flatMap((o) => (o.type === "Fill" ? [o] : []));
    const picked = fills[0]?.makerId;
    if (picked === m.makerId) {
      this.same++;
      if (m.makerId >= FIRST_RESERVED_ID) this.sameUnknown++;
      return;
    }
    this.different++;
    this.book = undefined;
    if (picked !== undefined && picked >= FIRST_RESERVED_ID) this.differentUnknown++;
    else if (this.examples.length < EXAMPLES) {
      const ours = fills.map((f) => `${f.qty} of ${name(f.makerId)} at ${f.price}`).join(", ");
      this.examples.push(`row ${m.eventSeq}: recorded ${m.qty} of ${name(m.makerId)} at ${m.price}, our engine fills ${ours}`);
    }
  }
}

/** Add a resting order; false if it traded instead (only Accepted means that it rests). */
function rests(book: OrderBook, id: OrderId, side: Side, price: Price, qty: Qty): boolean {
  return book.apply({ type: "NewLimit", orderId: id, participant: LEGACY_PARTICIPANT, side, price, qty }).length === 1;
}

const name = (id: OrderId): string => (id >= FIRST_RESERVED_ID ? "an unknown order" : `order ${id}`);
