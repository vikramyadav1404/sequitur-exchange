// CLOSING-AUCTION UNCROSS (D43), modelled on HKEX's Closing Auction Session (not an exact copy). Pure.
//
// Candidates: every limit price in the book, plus the reference price.
// Clearing price, chosen in this order:
//   1. maximum executable volume, where volume(p) = min(demand(p), supply(p)),
//      demand(p) = at-auction buys + buy limits >= p, supply(p) = at-auction sells + sell limits <= p;
//   2. tie -> minimum |surplus| (surplus = demand - supply);
//   3. tie -> market pressure: if every tied price has buy surplus, the highest price; if every one has
//      sell surplus, the lowest price;
//   4. otherwise -> the price closest to the reference price (equidistant: the lower one).
// Volume 0 everywhere: no uncross.
// Allocation at the clearing price: at-auction orders first (arrival order), then limit orders by price
// (best first) and arrival (FIFO). Buys and sells are paired greedily, so at most one order per side is
// partially filled. Every fill is at the clearing price.

import type { OrderId, Price, Qty, Side } from "../domain/types.js";

/** One order taking part in the auction. `price` undefined = at-auction (market) order. Lists are in priority order. */
export type AuctionOrder = { readonly orderId: OrderId; readonly price: Price | undefined; readonly qty: number };

export type UncrossResult = {
  readonly price: Price | null;
  readonly volume: number; // rounded if it is above 2^53 - 1 (D54); the price and the fills are not
  readonly surplus: number; // demand - supply at the price (0 when no uncross)
  readonly fills: readonly { readonly sellId: OrderId; readonly buyId: OrderId; readonly qty: Qty }[];
};

// Demand and supply are bigints. Every quantity is exact, but their total can be above 2^53 - 1. As rounded numbers two volumes
// that differ would look the same, or the other way round, and the auction would choose another price than the rules say (B28).
const sumQty = (os: readonly AuctionOrder[]) => os.reduce((n, o) => n + BigInt(o.qty), 0n);
const size = (n: bigint) => (n < 0n ? -n : n);
// Not Math.min(...ns): there can be more prices than a call can have arguments (D65).
const least = <N extends number | bigint>(ns: readonly N[]) => ns.reduce((a, b) => (b < a ? b : a));
const greatest = <N extends number | bigint>(ns: readonly N[]) => ns.reduce((a, b) => (b > a ? b : a));

/** Which candidate wins (rules 2-4), given the ones with the maximum volume. The reference has its own version. */
function tieBreak(tied: readonly { price: number; surplus: bigint }[], referencePrice: number): number {
  const minAbs = least(tied.map((c) => size(c.surplus)));
  const left = tied.filter((c) => size(c.surplus) === minAbs);
  if (left.length === 1) return (left[0] as { price: number }).price;
  if (left.every((c) => c.surplus > 0n)) return greatest(left.map((c) => c.price));
  if (left.every((c) => c.surplus < 0n)) return least(left.map((c) => c.price));
  const dist = least(left.map((c) => Math.abs(c.price - referencePrice)));
  return least(left.filter((c) => Math.abs(c.price - referencePrice) === dist).map((c) => c.price));
}

/** `buys`/`sells` are each in priority order: at-auction orders first, then limits best price first, FIFO. */
export function uncross(buys: readonly AuctionOrder[], sells: readonly AuctionOrder[], referencePrice: Price): UncrossResult {
  const mktBuy = sumQty(buys.filter((o) => o.price === undefined));
  const mktSell = sumQty(sells.filter((o) => o.price === undefined));
  const bidLimits = buys.filter((o) => o.price !== undefined) as { orderId: OrderId; price: Price; qty: number }[];
  const askLimits = sells.filter((o) => o.price !== undefined) as { orderId: OrderId; price: Price; qty: number }[];
  const candidates = [...new Set<number>([referencePrice, ...bidLimits.map((o) => o.price), ...askLimits.map((o) => o.price)])].sort((a, b) => a - b);

  // demand(p): walk candidates from high to low, adding bids whose price is >= p (bids sorted high->low).
  const demand = new Map<number, bigint>();
  const bidsDesc = [...bidLimits].sort((a, b) => b.price - a.price);
  let d = mktBuy;
  let i = 0;
  for (let k = candidates.length - 1; k >= 0; k--) {
    const p = candidates[k] as number;
    while (i < bidsDesc.length && (bidsDesc[i] as { price: number }).price >= p) d += BigInt((bidsDesc[i++] as { qty: number }).qty);
    demand.set(p, d);
  }
  // supply(p): walk candidates from low to high, adding asks whose price is <= p (asks sorted low->high).
  const supply = new Map<number, bigint>();
  const asksAsc = [...askLimits].sort((a, b) => a.price - b.price);
  let s = mktSell;
  let j = 0;
  for (const p of candidates) {
    while (j < asksAsc.length && (asksAsc[j] as { price: number }).price <= p) s += BigInt((asksAsc[j++] as { qty: number }).qty);
    supply.set(p, s);
  }

  const scored = candidates.map((p) => {
    const dp = demand.get(p) as bigint;
    const sp = supply.get(p) as bigint;
    return { price: p, volume: dp < sp ? dp : sp, surplus: dp - sp };
  });
  const maxVol = greatest(scored.map((c) => c.volume));
  if (maxVol === 0n) return { price: null, volume: 0, surplus: 0, fills: [] };
  const price = tieBreak(scored.filter((c) => c.volume === maxVol), referencePrice) as Price;
  const surplus = (scored.find((c) => c.price === price) as { surplus: bigint }).surplus;
  return { price, volume: Number(maxVol), surplus: Number(surplus), fills: allocate(buys, sells, price) };
}

/**
 * Pair eligible buys and sells in priority order until one side has nothing left. That is exactly the volume at
 * `price`, without counting it: a total can be above 2^53 - 1, where numbers are rounded (BUG_DIARY B8).
 */
export function allocate(buys: readonly AuctionOrder[], sells: readonly AuctionOrder[], price: Price): { sellId: OrderId; buyId: OrderId; qty: Qty }[] {
  const eligible = (os: readonly AuctionOrder[], side: Side) =>
    os.filter((o) => o.price === undefined || (side === "Buy" ? o.price >= price : o.price <= price)).map((o) => ({ ...o, left: o.qty }));
  const b = eligible(buys, "Buy");
  const s = eligible(sells, "Sell");
  const fills: { sellId: OrderId; buyId: OrderId; qty: Qty }[] = [];
  let x = 0;
  let y = 0;
  while (x < b.length && y < s.length) {
    const bo = b[x] as { orderId: OrderId; left: number };
    const so = s[y] as { orderId: OrderId; left: number };
    const q = Math.min(bo.left, so.left);
    fills.push({ sellId: so.orderId, buyId: bo.orderId, qty: q as Qty });
    bo.left -= q;
    so.left -= q;
    if (bo.left === 0) x++;
    if (so.left === 0) y++;
  }
  return fills;
}
