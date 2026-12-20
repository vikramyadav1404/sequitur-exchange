// PUBLIC MARKET-DATA FEED: engine outputs -> Trade + L2Update messages.
//
// Feed message format (contract):
//   Trade      { type: "Trade",    seq, eventSeq, price, qty, aggressorSide }   aggressorSide "Auction" for an uncross
//   L2Update   { type: "L2Update", seq, eventSeq, side, price, newTotalQty }   (newTotalQty 0 = level removed)
//   Indicative { type: "Indicative", seq, eventSeq, price, volume, imbalance, imbalanceSide }   during the closing
//              auction only, after the L2Updates: the price the auction would uncross at now (null: none),
//              the volume, and the unmatched qty at that price on the side that has it (D43)
// - seq:      the feed's own counter, 1, 2, 3, ... with no gaps (clients detect loss with it)
// - eventSeq: the engine event that caused the message
// Per event: all Trades first (in fill order), then L2Updates for every level whose total changed,
// bids best -> worst, then asks best -> worst. Order ids never appear in the public feed.

import type { BookSnapshot } from "../domain/book.js";
import { commandSide, fillAggressor } from "../domain/aggressor.js";
import type { Output, Price, Qty, SeqNo, SequencedEvent, Side } from "../domain/types.js";

export type Trade = {
  readonly type: "Trade";
  readonly seq: number;
  readonly eventSeq: SeqNo;
  readonly price: Price;
  readonly qty: Qty;
  readonly aggressorSide: Side | "Auction";
};

export type Indicative = {
  readonly type: "Indicative";
  readonly seq: number;
  readonly eventSeq: SeqNo;
  readonly price: Price | null;
  readonly volume: number;
  readonly imbalance: number; // >= 0
  readonly imbalanceSide: Side | null; // null when there is no imbalance
};

/** What the auction would do right now, as the engine reports it (`indicative()`). */
export type IndicativeView = { readonly price: Price | null; readonly volume: number; readonly surplus: number };

export type L2Update = {
  readonly type: "L2Update";
  readonly seq: number;
  readonly eventSeq: SeqNo;
  readonly side: Side;
  readonly price: Price;
  readonly newTotalQty: number;
};

export type FeedMessage = Trade | L2Update | Indicative;

/** Aggregated book: price -> total resting qty, best price first. */
export type L2Book = {
  readonly bids: readonly (readonly [Price, number])[];
  readonly asks: readonly (readonly [Price, number])[];
};

export function aggregateL2(snap: BookSnapshot): L2Book {
  const agg = (levels: BookSnapshot["bids"]) =>
    levels.map((l) => [l.price, l.orders.reduce((sum, o) => sum + o.qty, 0)] as const);
  return { bids: agg(snap.bids), asks: agg(snap.asks) };
}

export class FeedPublisher {
  private nextSeq = 1;

  /** Build the messages for one processed event, given the book before and after it. */
  /** `indicative` is given only while the closing auction runs (D43). */
  publish(event: SequencedEvent, outputs: readonly Output[], before: L2Book, after: L2Book, indicative?: IndicativeView): FeedMessage[] {
    const msgs: FeedMessage[] = [];
    const cmd = event.command;
    // The aggressor is the new order, or for an Amend the amended order (its side is in the Amended output).
    const side = commandSide(cmd, outputs);
    for (const o of outputs) {
      if (o.type !== "Fill") continue;
      msgs.push({ type: "Trade", seq: this.nextSeq++, eventSeq: event.seq, price: o.price, qty: o.qty, aggressorSide: fillAggressor(o, side, cmd.type) });
    }
    for (const [side, b, a] of [["Buy", before.bids, after.bids], ["Sell", before.asks, after.asks]] as const) {
      for (const [price, newTotalQty] of diffLevels(side, b, a)) {
        msgs.push({ type: "L2Update", seq: this.nextSeq++, eventSeq: event.seq, side, price, newTotalQty });
      }
    }
    if (indicative !== undefined) {
      const s = indicative.surplus;
      msgs.push({
        type: "Indicative",
        seq: this.nextSeq++,
        eventSeq: event.seq,
        price: indicative.price,
        volume: indicative.volume,
        imbalance: Math.abs(s),
        imbalanceSide: s > 0 ? "Buy" : s < 0 ? "Sell" : null,
      });
    }
    return msgs;
  }
}

/** Levels whose total changed (new total, 0 if removed), best price first. */
function diffLevels(side: Side, before: L2Book["bids"], after: L2Book["bids"]): (readonly [Price, number])[] {
  const old = new Map(before);
  const now = new Map(after);
  const prices = [...new Set([...old.keys(), ...now.keys()])];
  prices.sort((x, y) => (side === "Buy" ? y - x : x - y)); // bids high -> low, asks low -> high
  const changed: (readonly [Price, number])[] = [];
  for (const p of prices) {
    const q = now.get(p) ?? 0;
    if ((old.get(p) ?? 0) !== q) changed.push([p, q]);
  }
  return changed;
}
