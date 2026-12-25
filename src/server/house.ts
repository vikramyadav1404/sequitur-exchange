// THE HOUSE (D58): two simple traders of the server itself, so that somebody who comes alone finds a market. The maker
// keeps a few buy and sell orders around a price that moves slowly; the taker trades with the book now and then. They
// send ordinary commands and are in the log like everybody else. Seeded, no clock: the caller decides when a step is due.

import type { OrderId, ParticipantId, Side } from "../domain/types.js";
import { Rand } from "../sim/rand.js";
import { HOUSE, type Market } from "./market.js";

export const LEVELS = 5; // price levels that the maker wants on each side
const LOWEST = LEVELS + 1; // so that every price is above 0

/** Where the house trades. In a cluster its commands go through the leader's desk, and it sees them in the book when they are confirmed. */
export type Floor = Pick<Market, "phase" | "haltedAt" | "lastPrice" | "book"> & { submit(who: ParticipantId, body: object): unknown };

export class House {
  private readonly rand: Rand;
  private middle = 100;

  constructor(
    private readonly market: Floor,
    seed: number,
  ) {
    this.rand = new Rand(seed);
  }

  /** The maker buys below this price and sells above it. */
  price(): number {
    return this.middle;
  }

  /** One step: the price may move a tick, the maker puts its orders around it, and sometimes the taker trades. */
  step(): void {
    if (this.market.phase() !== "Continuous" || this.market.haltedAt() > 0) return; // in an auction the traders are among themselves
    this.move();
    this.quote();
    if (this.rand.chance(35)) {
      const side = this.rand.pick<Side>(["Buy", "Sell"]);
      this.market.submit(HOUSE.taker, { type: "NewMarket", side, qty: this.rand.int(1, 8) });
    }
  }

  /** A tick up or down now and then. If the others trade far away, go there: the price collar (D32) refuses orders here. */
  private move(): void {
    const last = this.market.lastPrice() ?? this.middle;
    const step = this.rand.chance(25) ? this.rand.pick([-1, 1]) : 0;
    this.middle = Math.max(LOWEST, Math.abs(last - this.middle) > LEVELS ? last : this.middle + step);
  }

  /** Cancel the maker's orders that it does not want any more, and add the ones that are missing. */
  private quote(): void {
    const missing = new Map<number, Side>();
    for (let k = 1; k <= LEVELS; k++) missing.set(this.middle - k, "Buy").set(this.middle + k, "Sell");
    for (const { orderId, side, price } of this.orders()) {
      if (missing.get(price) === side) missing.delete(price);
      else this.market.submit(HOUSE.maker, { type: "Cancel", orderId });
    }
    for (const [price, side] of missing) this.market.submit(HOUSE.maker, { type: "NewLimit", side, price, qty: this.rand.int(3, 15) });
  }

  /** What the maker has in the book. */
  private orders(): { readonly orderId: OrderId; readonly side: Side; readonly price: number }[] {
    const { bids, asks } = this.market.book();
    const of = (side: Side, levels: typeof bids) =>
      levels.flatMap((l) => l.orders.filter((o) => o.participant === HOUSE.maker).map((o) => ({ orderId: o.orderId, side, price: l.price })));
    return [...of("Buy", bids), ...of("Sell", asks)];
  }
}
