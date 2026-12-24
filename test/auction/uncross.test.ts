// The uncross (D43). Tie-break stories, then the differential property against the
// brute-force reference, then the auction properties.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { uncross, type AuctionOrder } from "../../src/auction/uncross.js";
import { referenceUncross } from "../../src/reference/referenceAuction.js";
import type { OrderId, Price } from "../../src/domain/types.js";

let nextId = 1;
const o = (price: number | undefined, qty: number): AuctionOrder => ({ orderId: nextId++ as OrderId, price: price as Price | undefined, qty });
/** Put each side in priority order: at-auction first, then best price, then arrival. */
const prio = (os: AuctionOrder[], side: "Buy" | "Sell") =>
  [...os].sort((a, b) => {
    if (a.price === undefined || b.price === undefined) return (a.price === undefined ? 0 : 1) - (b.price === undefined ? 0 : 1) || a.orderId - b.orderId;
    return (side === "Buy" ? b.price - a.price : a.price - b.price) || a.orderId - b.orderId;
  });
const run = (buys: AuctionOrder[], sells: AuctionOrder[], ref: number) => {
  const r = uncross(prio(buys, "Buy"), prio(sells, "Sell"), ref as Price);
  return `price ${r.price ?? "-"} volume ${r.volume} surplus ${r.surplus} fills ${r.fills.map((f) => `s#${f.sellId}/b#${f.buyId}x${f.qty}`).join(" ")}`;
};

describe("uncross: each rule as a story", () => {
  it("U1. maximum executable volume wins", () => {
    nextId = 1;
    // at 100: demand 8, supply 3 -> volume 3; at 101 and 102: demand 5, supply 7 -> volume 5
    expect(run([o(102, 5), o(100, 3)], [o(99, 3), o(101, 4)], 100)).toMatchInlineSnapshot(`"price 101 volume 5 surplus -2 fills s#3/b#1x3 s#4/b#1x2"`);
  });

  it("U2. tie on volume -> minimum surplus", () => {
    nextId = 1;
    expect(run([o(105, 4), o(103, 2)], [o(101, 4), o(104, 3)], 103)).toMatchInlineSnapshot(`"price 103 volume 4 surplus 2 fills s#3/b#1x4"`);
  });

  it("U3. tie on volume and surplus, all buy surplus -> the highest price (market pressure)", () => {
    nextId = 1;
    expect(run([o(110, 9)], [o(100, 3), o(104, 2)], 102)).toMatchInlineSnapshot(`"price 110 volume 5 surplus 4 fills s#2/b#1x3 s#3/b#1x2"`);
  });

  it("U4. tie on volume and surplus, all sell surplus -> the lowest price", () => {
    nextId = 1;
    expect(run([o(100, 3), o(96, 2)], [o(90, 9)], 95)).toMatchInlineSnapshot(`"price 90 volume 5 surplus -4 fills s#3/b#1x3 s#3/b#2x2"`);
  });

  it("U5. no surplus at the tied prices -> the price closest to the reference", () => {
    nextId = 1;
    expect(run([o(104, 5)], [o(100, 5)], 103)).toMatchInlineSnapshot(`"price 103 volume 5 surplus 0 fills s#2/b#1x5"`);
  });

  it("U6. the reference price is always a candidate, so inside a tied range it wins", () => {
    nextId = 1;
    expect(run([o(104, 5)], [o(100, 5)], 102)).toMatchInlineSnapshot(`"price 102 volume 5 surplus 0 fills s#2/b#1x5"`);
  });

  it("U7. at-auction orders fill before limit orders at the same price", () => {
    nextId = 1;
    expect(run([o(101, 4), o(undefined, 3)], [o(101, 5)], 101)).toMatchInlineSnapshot(`"price 101 volume 5 surplus 2 fills s#3/b#2x3 s#3/b#1x2"`);
  });

  it("U8. only at-auction orders on both sides -> they trade at the reference price", () => {
    nextId = 1;
    expect(run([o(undefined, 3)], [o(undefined, 2)], 77)).toMatchInlineSnapshot(`"price 77 volume 2 surplus 1 fills s#2/b#1x2"`);
  });

  it("U9. nothing can trade -> no price, no fills", () => {
    nextId = 1;
    expect(run([o(99, 3)], [o(101, 3)], 100)).toMatchInlineSnapshot(`"price - volume 0 surplus 0 fills "`);
    expect(run([o(undefined, 3)], [], 100)).toMatchInlineSnapshot(`"price - volume 0 surplus 0 fills "`);
  });

  it("U11. tie on volume and surplus, buyers over at one price and sellers over at the other -> closest to the reference", () => {
    // at 100: demand 5, supply 3; at 101: demand 3, supply 5
    for (const [ref, expected] of [[100, 100], [101, 101], [90, 100], [110, 101]] as const) {
      nextId = 1;
      expect(run([o(100, 2), o(101, 3)], [o(100, 3), o(101, 2)], ref)).toContain(`price ${expected} volume 3 surplus ${expected === 100 ? 2 : -2} `);
    }
  });

  it("U10. lots are paired exactly also when their total is above 2^53 - 1, where numbers are rounded", () => {
    const max = Number.MAX_SAFE_INTEGER;
    for (const lots of [[max - 2, max - 1], [max, max, max]]) {
      nextId = 1;
      const sells = lots.map((qty) => o(100, qty));
      const buys = lots.map((qty) => o(100, qty));
      for (const f of [uncross, referenceUncross]) {
        const fills = f(buys, sells, 100 as Price).fills;
        expect(fills).toEqual(lots.map((qty, i) => ({ sellId: i + 1, buyId: i + 1 + lots.length, qty })));
      }
    }
  });

  it("U12. the price is the one with the most lots also when the totals are above 2^53 - 1, where numbers are rounded", () => {
    nextId = 1;
    const max = Number.MAX_SAFE_INTEGER;
    const [buys, sells] = [[o(101, max), o(101, 2)], [o(100, max), o(100, 1), o(101, 1)]];
    // Demand is 2^53 + 1. At 100 one lot less can trade than at 101, but both volumes are the same number after rounding.
    for (const f of [uncross, referenceUncross]) {
      const r = f(buys, sells, 100 as Price);
      expect(r.price).toBe(101);
      expect(r.fills.map((x) => x.qty)).toEqual([max, 1, 1]);
    }
  });
});

/** Random auction orders on both sides (some at-auction), already in priority order. */
const auctionArb = (first: number) =>
  fc
    .tuple(
      fc.array(fc.record({ mkt: fc.boolean(), px: fc.integer({ min: 95, max: 105 }), q: fc.integer({ min: first, max: first + 8 }) }), { maxLength: 12, size: "max" }),
      fc.array(fc.record({ mkt: fc.boolean(), px: fc.integer({ min: 95, max: 105 }), q: fc.integer({ min: first, max: first + 8 }) }), { maxLength: 12, size: "max" }),
      fc.integer({ min: 93, max: 107 }),
    )
    .map(([b, s, ref]) => {
      let id = 1;
      const mk = (x: { mkt: boolean; px: number; q: number }) => ({ orderId: id++ as OrderId, price: (x.mkt && x.q % 3 === 0 ? undefined : x.px) as Price | undefined, qty: x.q });
      return { buys: prio(b.map(mk), "Buy"), sells: prio(s.map(mk), "Sell"), ref: ref as Price };
    });
const ordersArb = auctionArb(1);

const runs = Number(process.env["PROP_RUNS"] ?? 500);

describe("uncross: properties", () => {
  it("the real uncross equals the brute-force reference (differential)", () => {
    fc.assert(
      fc.property(ordersArb, ({ buys, sells, ref }) => {
        expect(uncross(buys, sells, ref)).toEqual(referenceUncross(buys, sells, ref));
      }),
      { numRuns: runs },
    );
  });

  it("the same with quantities close to 2^53 - 1, where every total has to be counted exactly (B28)", () => {
    fc.assert(
      fc.property(auctionArb(Number.MAX_SAFE_INTEGER - 8), ({ buys, sells, ref }) => {
        const r = uncross(buys, sells, ref);
        expect(r).toEqual(referenceUncross(buys, sells, ref));
        const lots = (os: readonly { price: Price | undefined; qty: number }[], takes: (limit: number) => boolean) => os.filter((x) => x.price === undefined || takes(x.price)).reduce((n, x) => n + BigInt(x.qty), 0n);
        const traded = r.fills.reduce((n, f) => n + BigInt(f.qty), 0n);
        for (let p = 90; p <= 110; p++) {
          const [d, s] = [lots(buys, (limit) => limit >= p), lots(sells, (limit) => limit <= p)];
          if (d > traded && s > traded) throw new Error(`price ${p} could trade ${d < s ? d : s} lots, not only ${traded}`);
        }
      }),
      { numRuns: runs },
    );
  });

  it("every fill is at the clearing price; no buy fills above its limit, no sell below; volume = sum of fills", () => {
    fc.assert(
      fc.property(ordersArb, ({ buys, sells, ref }) => {
        const r = uncross(buys, sells, ref);
        const price = new Map([...buys, ...sells].map((x) => [x.orderId, x.price]));
        for (const f of r.fills) {
          const bp = price.get(f.buyId);
          const sp = price.get(f.sellId);
          if (bp !== undefined && r.price !== null && bp < r.price) throw new Error(`buy #${f.buyId} limit ${bp} filled at ${r.price}`);
          if (sp !== undefined && r.price !== null && sp > r.price) throw new Error(`sell #${f.sellId} limit ${sp} filled at ${r.price}`);
        }
        expect(r.fills.reduce((n, f) => n + f.qty, 0)).toBe(r.volume);
      }),
      { numRuns: runs },
    );
  });

  it("the matched volume is the maximum over ALL prices (every integer from 1 to 200)", () => {
    fc.assert(
      fc.property(ordersArb, ({ buys, sells, ref }) => {
        const r = uncross(buys, sells, ref);
        for (let p = 1; p <= 200; p++) {
          const d = buys.filter((x) => x.price === undefined || x.price >= p).reduce((n, x) => n + x.qty, 0);
          const s = sells.filter((x) => x.price === undefined || x.price <= p).reduce((n, x) => n + x.qty, 0);
          if (Math.min(d, s) > r.volume) throw new Error(`price ${p} could match ${Math.min(d, s)} > ${r.volume}`);
        }
      }),
      { numRuns: runs },
    );
  });

  it("at most one partially filled order per side, and higher-priority orders fill completely first", () => {
    fc.assert(
      fc.property(ordersArb, ({ buys, sells, ref }) => {
        const r = uncross(buys, sells, ref);
        for (const [side, key] of [[buys, "buyId"], [sells, "sellId"]] as const) {
          const filled = new Map<number, number>();
          for (const f of r.fills) filled.set(f[key], (filled.get(f[key]) ?? 0) + f.qty);
          const partial = side.filter((x) => (filled.get(x.orderId) ?? 0) > 0 && (filled.get(x.orderId) ?? 0) < x.qty);
          expect(partial.length).toBeLessThanOrEqual(1);
          // priority: once an eligible order is not completely filled, no later order gets anything
          let open = false;
          for (const x of side) {
            const got = filled.get(x.orderId) ?? 0;
            if (open && got > 0) throw new Error(`#${x.orderId} filled after an order before it was left open`);
            if (got < x.qty && (r.price === null || x.price === undefined || (key === "buyId" ? x.price >= r.price : x.price <= r.price))) open = true;
          }
        }
      }),
      { numRuns: runs },
    );
  });
});
