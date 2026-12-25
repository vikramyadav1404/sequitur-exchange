// EVENTS WITH VERY MANY OUTPUTS (D65), always the same ones: for the tests, for the comparison with OCaml and for the
// benchmark. Each list of commands ends with one that has at least `n` outputs, or that has to choose between `n` prices.

import { orderId, participantId, price, qty, type EngineCommand, type NewLimit, type Result, type Side } from "../domain/types.js";

function valid<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

const limit = (id: number, side: Side, px: number, trader: string): NewLimit => ({
  type: "NewLimit",
  orderId: valid(orderId(id)),
  participant: valid(participantId(trader)),
  side,
  price: valid(price(px)),
  qty: valid(qty(1)),
});

const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, k) => make(k + 1));
const auction = (referencePrice: number): EngineCommand => ({ type: "PhaseChange", to: "AuctionInput", referencePrice: valid(price(referencePrice)), bandPercent: 50 });

export const LARGE_EVENTS: Readonly<Record<string, (n: number) => EngineCommand[]>> = {
  /** One market order takes n resting orders. */
  sweep: (n) => [
    ...times(n, (i) => limit(i, "Sell", 100, `M${i % 7}`)),
    { type: "NewMarket", orderId: valid(orderId(n + 1)), participant: valid(participantId("T")), side: "Buy", qty: valid(qty(n)) },
  ],
  /** One order meets n orders of the same trader, and self-match prevention cancels all of them (D30). */
  selfMatch: (n) => [...times(n, (i) => limit(i, "Sell", 100, "T")), limit(n + 1, "Buy", 100, "T")],
  /** The closing auction ends with n fills (D43). */
  uncross: (n) => [auction(100), ...times(2 * n, (i) => limit(i, i % 2 === 0 ? "Buy" : "Sell", i % 2 === 0 ? 101 : 99, `A${i % 7}`)), { type: "PhaseChange", to: "Closed" }],
  /** The closing auction with one buyer and one seller, and n prices at which the same volume could trade. */
  prices: (n) => [
    auction(4 * n),
    limit(1, "Sell", 2 * n, "S"),
    limit(2, "Buy", 6 * n, "B"),
    ...times(n, (i) => limit(i + 2, i % 2 === 0 ? "Buy" : "Sell", i % 2 === 0 ? 2 * n + i : 6 * n - i, `A${i % 7}`)),
    { type: "PhaseChange", to: "Closed" },
  ],
  /** The operator cancels n orders of seven traders, each at a price of its own, on both sides of the book (D88). */
  cancelEverybody: (n) => [...times(n, (i) => limit(i, i % 2 === 0 ? "Buy" : "Sell", i % 2 === 0 ? 2 * n - i : 2 * n + i, `M${i % 7}`)), { type: "OperatorCancel", everybody: true }],
  /** One trader cancels n orders, and in the queue one of somebody else is behind each of them. */
  cancelMine: (n) => [...times(2 * n, (i) => limit(i, "Sell", 100, i % 2 === 0 ? "S" : "T")), { type: "CancelAll", participant: valid(participantId("T")) }],
  /** The same with a price for every order, the later the better, so that a price of somebody else lies between any two of his (D89). */
  cancelApart: (n) => [...times(2 * n, (i) => limit(i, "Sell", 4 * n - i, i % 2 === 0 ? "S" : "T")), { type: "CancelAll", participant: valid(participantId("T")) }],
};
