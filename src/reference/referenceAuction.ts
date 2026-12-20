// REFERENCE UNCROSS (D43): brute force, written to be obviously right. For every candidate price
// (every limit price and the reference price) it counts demand and supply by looking at every order.
// Never optimise this file: it is the oracle for src/auction/uncross.ts.

import { allocate, tieBreak, type AuctionOrder, type UncrossResult } from "../auction/uncross.js";
import type { Price } from "../domain/types.js";

export function referenceUncross(buys: readonly AuctionOrder[], sells: readonly AuctionOrder[], referencePrice: Price): UncrossResult {
  const prices = [referencePrice, ...buys.map((o) => o.price), ...sells.map((o) => o.price)].filter((p): p is Price => p !== undefined);
  const results: { price: number; volume: number; surplus: number }[] = [];
  for (const p of new Set(prices)) {
    let demand = 0;
    for (const o of buys) if (o.price === undefined || o.price >= p) demand += o.qty;
    let supply = 0;
    for (const o of sells) if (o.price === undefined || o.price <= p) supply += o.qty;
    results.push({ price: p, volume: Math.min(demand, supply), surplus: demand - supply });
  }
  let best = 0;
  for (const r of results) if (r.volume > best) best = r.volume;
  if (best === 0) return { price: null, volume: 0, surplus: 0, fills: [] };
  const price = tieBreak(results.filter((r) => r.volume === best), referencePrice) as Price;
  const surplus = (results.find((r) => r.price === price) as { surplus: number }).surplus;
  return { price, volume: best, surplus, fills: allocate(buys, sells, price, best) };
}
