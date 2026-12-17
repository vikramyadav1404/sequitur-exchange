// Short helpers for hand-written tests. Tests use plain numbers; these turn them into
// branded values through the real validating constructors (so a bad test value fails loudly).

import type { Book } from "../../src/domain/book.js";
import { OrderBook } from "../../src/book/orderBook.js";
import { ReferenceBook } from "../../src/reference/referenceBook.js";
import { renderBook } from "../../src/book/render.js";
import {
  orderId,
  price,
  qty,
  RejectReason,
  type Command,
  type Output,
  type Result,
} from "../../src/domain/types.js";

export function must<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

export const buy = (id: number, px: number, q: number): Command => ({
  type: "NewLimit", orderId: must(orderId(id)), side: "Buy", price: must(price(px)), qty: must(qty(q)),
});
export const sell = (id: number, px: number, q: number): Command => ({
  type: "NewLimit", orderId: must(orderId(id)), side: "Sell", price: must(price(px)), qty: must(qty(q)),
});
export const marketBuy = (id: number, q: number): Command => ({
  type: "NewMarket", orderId: must(orderId(id)), side: "Buy", qty: must(qty(q)),
});
export const marketSell = (id: number, q: number): Command => ({
  type: "NewMarket", orderId: must(orderId(id)), side: "Sell", qty: must(qty(q)),
});
export const iocBuy = (id: number, px: number, q: number): Command => ({
  type: "NewIOC", orderId: must(orderId(id)), side: "Buy", price: must(price(px)), qty: must(qty(q)),
});
export const iocSell = (id: number, px: number, q: number): Command => ({
  type: "NewIOC", orderId: must(orderId(id)), side: "Sell", price: must(price(px)), qty: must(qty(q)),
});
export const cancel = (id: number): Command => ({ type: "Cancel", orderId: must(orderId(id)) });

export const accepted: Output = { type: "Accepted" };
export const fill = (makerId: number, takerId: number, px: number, q: number): Output => ({
  type: "Fill",
  makerId: must(orderId(makerId)),
  takerId: must(orderId(takerId)),
  price: must(price(px)),
  qty: must(qty(q)),
});
export const cancelled = (id: number, remaining: number): Output => ({
  type: "Cancelled", orderId: must(orderId(id)), remainingQty: must(qty(remaining)),
});
export const rejectedDuplicate: Output = { type: "Rejected", reason: RejectReason.DuplicateOrderId };
export const rejectedUnknown: Output = { type: "Rejected", reason: RejectReason.UnknownOrderId };

/** Apply commands in order; returns the outputs of each command. */
export function run(book: Book, cmds: readonly Command[]): Output[][] {
  return cmds.map((c) => book.apply(c));
}

export const render = (book: Book): string => renderBook(book.snapshot());

export type BookFactory = () => Book;

export const BOOKS: readonly (readonly [string, BookFactory])[] = [
  ["reference", () => new ReferenceBook()],
  ["real", () => new OrderBook()],
];
