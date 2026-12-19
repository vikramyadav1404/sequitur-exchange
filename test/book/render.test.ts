import { describe, expect, it } from "vitest";
import { renderBook } from "../../src/book/render.js";
import type { BookSnapshot } from "../../src/domain/book.js";
import { must, who } from "../support/builders.js";
import { orderId, price, qty } from "../../src/domain/types.js";

const o = (id: number, q: number) => ({ orderId: must(orderId(id)), qty: must(qty(q)), participant: who("P1") });
const p = (n: number) => must(price(n));

describe("renderBook", () => {
  it("prints asks worst -> best, a spread line, then bids best -> worst", () => {
    const snap: BookSnapshot = {
      bids: [{ price: p(100), orders: [o(1, 5)] }, { price: p(99), orders: [o(5, 2), o(6, 7)] }],
      asks: [{ price: p(101), orders: [o(2, 3), o(3, 1)] }, { price: p(1003), orders: [o(4, 5)] }],
    };
    expect(renderBook(snap)).toMatchInlineSnapshot(`
      "ASK 1003 | #4:5
      ASK  101 | #2:3 #3:1
      ----------
      BID  100 | #1:5
      BID   99 | #5:2 #6:7"
    `);
  });

  it("prints a one-sided book", () => {
    expect(renderBook({ bids: [], asks: [{ price: p(7), orders: [o(1, 1)] }] })).toMatchInlineSnapshot(`
      "ASK 7 | #1:1
      -------"
    `);
  });
});
