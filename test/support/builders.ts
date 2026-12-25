// Short helpers for hand-written tests. Tests use plain numbers; these turn them into
// branded values through the real validating constructors (so a bad test value fails loudly).

import type { Book } from "../../src/domain/book.js";
import { OrderBook } from "../../src/book/orderBook.js";
import { ReferenceBook } from "../../src/reference/referenceBook.js";
import { renderBook } from "../../src/book/render.js";
import {
  orderId,
  participantId,
  price,
  qty,
  RejectReason,
  type Command,
  type EngineCommand,
  type Output,
  type ParticipantId,
  type Price,
  type Result,
  type StpMode,
} from "../../src/domain/types.js";

export function must<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

/** Participants used when a test does not name one: buy-side builders use P1, sell-side builders P2,
 *  so a cross between unnamed orders is never a self-match (D30). */
export const P1 = "P1";
export const P2 = "P2";
export const who = (p: string): ParticipantId => must(participantId(p));

export const buy = (id: number, px: number, q: number, p: string = P1): Command => ({
  type: "NewLimit", orderId: must(orderId(id)), participant: who(p), side: "Buy", price: must(price(px)), qty: must(qty(q)),
});
export const sell = (id: number, px: number, q: number, p: string = P2): Command => ({
  type: "NewLimit", orderId: must(orderId(id)), participant: who(p), side: "Sell", price: must(price(px)), qty: must(qty(q)),
});
export const marketBuy = (id: number, q: number, p: string = P1): Command => ({
  type: "NewMarket", orderId: must(orderId(id)), participant: who(p), side: "Buy", qty: must(qty(q)),
});
export const marketSell = (id: number, q: number, p: string = P2): Command => ({
  type: "NewMarket", orderId: must(orderId(id)), participant: who(p), side: "Sell", qty: must(qty(q)),
});
export const iocBuy = (id: number, px: number, q: number, p: string = P1): Command => ({
  type: "NewIOC", orderId: must(orderId(id)), participant: who(p), side: "Buy", price: must(price(px)), qty: must(qty(q)),
});
export const iocSell = (id: number, px: number, q: number, p: string = P2): Command => ({
  type: "NewIOC", orderId: must(orderId(id)), participant: who(p), side: "Sell", price: must(price(px)), qty: must(qty(q)),
});
export const fokBuy = (id: number, px: number, q: number, p: string = P1): Command => ({
  type: "NewFOK", orderId: must(orderId(id)), participant: who(p), side: "Buy", price: must(price(px)), qty: must(qty(q)),
});
export const fokSell = (id: number, px: number, q: number, p: string = P2): Command => ({
  type: "NewFOK", orderId: must(orderId(id)), participant: who(p), side: "Sell", price: must(price(px)), qty: must(qty(q)),
});
export const postBuy = (id: number, px: number, q: number, p: string = P1): Command => ({
  type: "NewLimit", orderId: must(orderId(id)), participant: who(p), side: "Buy", price: must(price(px)), qty: must(qty(q)), postOnly: true,
});
export const postSell = (id: number, px: number, q: number, p: string = P2): Command => ({
  type: "NewLimit", orderId: must(orderId(id)), participant: who(p), side: "Sell", price: must(price(px)), qty: must(qty(q)), postOnly: true,
});
/** Amend: change price and/or remaining qty of a resting order. */
export const amend = (id: number, change: { price?: number; qty?: number }): Command => ({
  type: "Amend",
  orderId: must(orderId(id)),
  ...(change.price === undefined ? {} : { newPrice: must(price(change.price)) }),
  ...(change.qty === undefined ? {} : { newQty: must(qty(change.qty)) }),
});
/** Amend: change price and/or the whole quantity of an order, with what it has filled (D87). */
export const amendWhole = (id: number, total: number, newPrice?: number): Command => ({
  type: "Amend",
  orderId: must(orderId(id)),
  ...(newPrice === undefined ? {} : { newPrice: must(price(newPrice)) }),
  newTotalQty: must(qty(total)),
});
export const halt: EngineCommand = { type: "Halt" };
export const resume: EngineCommand = { type: "Resume" };
/** All orders of `p`, sent by himself or by the operator, and the ones of everybody (D88). */
export const cancelAll = (p: string): EngineCommand => ({ type: "CancelAll", participant: who(p) });
export const operatorCancels = (p: string): EngineCommand => ({ type: "OperatorCancel", participant: who(p) });
export const disable = (p: string): EngineCommand => ({ type: "Disable", participant: who(p) });
export const enable = (p: string): EngineCommand => ({ type: "Enable", participant: who(p) });
export const cancelEverybody: EngineCommand = { type: "OperatorCancel", everybody: true };

/** The same new-order command with an explicit self-match prevention mode. */
export const withStp = (cmd: Command, stp: StpMode): Command => {
  if (cmd.type === "Cancel" || cmd.type === "Amend") throw new Error("stp only goes on new orders");
  return { ...cmd, stp };
};
export const cancel = (id: number): Command => ({ type: "Cancel", orderId: must(orderId(id)) });

export const accepted = (id: number): Output => ({ type: "Accepted", orderId: must(orderId(id)) });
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
export const rejectedDuplicate = (id: number): Output => ({ type: "Rejected", orderId: must(orderId(id)), reason: RejectReason.DuplicateOrderId });
export const rejectedUnknown = (id: number): Output => ({ type: "Rejected", orderId: must(orderId(id)), reason: RejectReason.UnknownOrderId });

/** Apply commands in order; returns the outputs of each command. */
export function run(book: Book, cmds: readonly Command[]): Output[][] {
  return cmds.map((c) => book.apply(c));
}

export const render = (book: Book): string => renderBook(book.snapshot());

export type BookFactory = () => Book;

/** Narrow ladder band, so tests hit both the ladder and its overflow (most test prices are 95..105). */
export const LADDER_BAND = { kind: "ladder", lo: 98 as Price, hi: 102 as Price } as const;

export const BOOKS: readonly (readonly [string, BookFactory])[] = [
  ["reference", () => new ReferenceBook()],
  ["real", () => new OrderBook()],
  ["real (tick ladder)", () => new OrderBook(LADDER_BAND)],
];
