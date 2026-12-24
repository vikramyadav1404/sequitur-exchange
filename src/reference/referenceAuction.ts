// REFERENCE UNCROSS (D43): brute force, written to be obviously right. For every candidate price
// (every limit price and the reference price) it counts demand and supply by looking at every order.
// Never optimise this file: it is the oracle for src/auction/uncross.ts.

import { allocate, type AuctionOrder, type UncrossResult } from "../auction/uncross.js";
import type { Price } from "../domain/types.js";

export function referenceUncross(buys: readonly AuctionOrder[], sells: readonly AuctionOrder[], referencePrice: Price): UncrossResult {
  const prices = [referencePrice, ...buys.map((o) => o.price), ...sells.map((o) => o.price)].filter((p): p is Price => p !== undefined);
  const results: { price: number; volume: bigint; surplus: bigint }[] = []; // exact, also above 2^53 (B28)
  for (const p of new Set(prices)) {
    let demand = 0n;
    for (const o of buys) if (o.price === undefined || o.price >= p) demand += BigInt(o.qty);
    let supply = 0n;
    for (const o of sells) if (o.price === undefined || o.price <= p) supply += BigInt(o.qty);
    results.push({ price: p, volume: demand < supply ? demand : supply, surplus: demand - supply });
  }
  let best = 0n;
  for (const r of results) if (r.volume > best) best = r.volume;
  if (best === 0n) return { price: null, volume: 0, surplus: 0, fills: [] };
  const price = pick(results.filter((r) => r.volume === best), referencePrice) as Price;
  const surplus = (results.find((r) => r.price === price) as { surplus: bigint }).surplus;
  return { price, volume: Number(best), surplus: Number(surplus), fills: allocate(buys, sells, price) };
}

const size = (n: bigint): bigint => (n < 0n ? -n : n);

/**
 * The tie-break rules written separately from the real one (so the differential test also checks
 * them): sort the tied prices by (|surplus|, then the market-pressure or reference rule) and take the first.
 */
function pick(tied: { price: number; surplus: bigint }[], referencePrice: number): number {
  const smallest = [...tied].sort((a, b) => Number(size(a.surplus) - size(b.surplus)));
  const best = size((smallest[0] as { surplus: bigint }).surplus);
  const left = smallest.filter((c) => size(c.surplus) === best);
  const allBuy = left.every((c) => c.surplus > 0n);
  const allSell = left.every((c) => c.surplus < 0n);
  left.sort((a, b) => {
    if (allBuy) return b.price - a.price; // buy pressure: highest price first
    if (allSell) return a.price - b.price; // sell pressure: lowest price first
    return Math.abs(a.price - referencePrice) - Math.abs(b.price - referencePrice) || a.price - b.price;
  });
  return (left[0] as { price: number }).price;
}
