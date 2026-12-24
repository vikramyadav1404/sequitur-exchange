// MARKET-DATA CLIENT: rebuilds an L2 book from feed messages ONLY.
// It has no access to the engine. If it sees a gap in the feed seq, it stops applying
// messages and reports the gap (a real client would then request a snapshot to resync).

import { err, ok, type Price, type Result } from "../domain/types.js";
import type { FeedMessage, Indicative, L2Book, Trade } from "./feed.js";

export class MarketDataClient {
  private readonly bids = new Map<Price, number>();
  private readonly asks = new Map<Price, number>();
  private lastSeq = 0;
  private gap: string | undefined;
  readonly trades: Trade[] = [];
  /** The latest indicative auction price, if the closing auction published one (D43). */
  indicative: Indicative | undefined;

  /** Of the trades only so many of the last ones are kept, at most twice as many. All of them, if nothing is said. */
  constructor(private readonly keepTrades = Infinity) {}

  /** Begin with a book that is there already, before the first message. */
  beginWith(book: L2Book): void {
    for (const [p, q] of book.bids) this.bids.set(p, q);
    for (const [p, q] of book.asks) this.asks.set(p, q);
  }

  apply(msg: FeedMessage): Result<void> {
    if (this.gap !== undefined) return err(`stale: ${this.gap}`);
    if (msg.seq !== this.lastSeq + 1) {
      this.gap = `gap in feed: expected seq ${this.lastSeq + 1}, got ${msg.seq}`;
      return err(this.gap);
    }
    this.lastSeq = msg.seq;
    switch (msg.type) {
      case "Trade":
        this.trades.push(msg);
        if (this.trades.length >= 2 * this.keepTrades) this.trades.splice(0, this.keepTrades);
        break;
      case "L2Update": {
        const side = msg.side === "Buy" ? this.bids : this.asks;
        if (msg.newTotalQty === 0) side.delete(msg.price);
        else side.set(msg.price, msg.newTotalQty);
        break;
      }
      case "Indicative":
        this.indicative = msg;
        break;
    }
    return ok(undefined);
  }

  isStale(): boolean {
    return this.gap !== undefined;
  }

  book(): L2Book {
    const sorted = (m: Map<Price, number>, desc: boolean) =>
      [...m.entries()].sort(([a], [b]) => (desc ? b - a : a - b)).map(([p, q]) => [p, q] as const);
    return { bids: sorted(this.bids, true), asks: sorted(this.asks, false) };
  }
}
