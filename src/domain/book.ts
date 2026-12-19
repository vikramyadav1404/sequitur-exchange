import type { Command, OrderId, Output, ParticipantId, Price, Qty } from "./types.js";

/** One resting order as seen in a snapshot. */
export type RestingOrder = {
  readonly orderId: OrderId;
  readonly qty: Qty; // remaining qty
  readonly participant: ParticipantId; // who sent the order that created it
  readonly postOnly?: true; // a post-only order stays post-only while it rests (D29)
};

/** One price level. `orders` is in FIFO (arrival) order. */
export type LevelSnapshot = {
  readonly price: Price;
  readonly orders: readonly RestingOrder[];
};

/** bids: best (highest) price first. asks: best (lowest) price first. */
export type BookSnapshot = {
  readonly bids: readonly LevelSnapshot[];
  readonly asks: readonly LevelSnapshot[];
};

/**
 * Contract shared by the reference book and the real book.
 * Both must return identical outputs and identical snapshots for the same command sequence.
 */
export interface Book {
  apply(cmd: Command): Output[];
  snapshot(): BookSnapshot;
}
