// Market and IOC orders: they never rest; whatever is unfilled comes back as Cancelled (D10).
// Runs on both books; the shared inline snapshot proves both render the same book.

import { describe, expect, it } from "vitest";
import {
  accepted,
  BOOKS,
  buy,
  cancelled,
  fill,
  iocBuy,
  iocSell,
  marketBuy,
  marketSell,
  rejectedDuplicate,
  render,
  run,
  sell,
} from "../support/builders.js";

describe.each(BOOKS)("%s book - market + IOC scenarios", (_name, makeBook) => {
  it("1. market order on an empty book is accepted, then fully cancelled", () => {
    const book = makeBook();
    expect(book.apply(marketBuy(1, 5))).toEqual([accepted(1), cancelled(1, 5)]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("2. market buy sweeps every ask level regardless of price", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 100, 2), sell(2, 150, 2), marketBuy(3, 3)]);
    expect(out[2]).toEqual([accepted(3), fill(1, 3, 100, 2), fill(2, 3, 150, 1)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "ASK 150 | #2:1
      ---------"
    `);
  });

  it("3. market sell bigger than the book: rest is cancelled, nothing rests", () => {
    const book = makeBook();
    const out = run(book, [buy(1, 100, 2), buy(2, 99, 1), marketSell(3, 10)]);
    expect(out[2]).toEqual([accepted(3), fill(1, 3, 100, 2), fill(2, 3, 99, 1), cancelled(3, 7)]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("4. market order fully filled emits no Cancelled", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 100, 5), marketBuy(2, 5)]);
    expect(out[1]).toEqual([accepted(2), fill(1, 2, 100, 5)]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("5. IOC fills up to its limit, rest is cancelled instead of resting", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 100, 2), sell(2, 102, 2), iocBuy(3, 101, 5)]);
    expect(out[2]).toEqual([accepted(3), fill(1, 3, 100, 2), cancelled(3, 3)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "ASK 102 | #2:2
      ---------"
    `);
  });

  it("6. IOC that does not cross is accepted and fully cancelled", () => {
    const book = makeBook();
    const out = run(book, [buy(1, 100, 4), iocSell(2, 101, 4)]);
    expect(out[1]).toEqual([accepted(2), cancelled(2, 4)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "---------
      BID 100 | #1:4"
    `);
  });

  it("7. IOC fully filled emits no Cancelled", () => {
    const book = makeBook();
    const out = run(book, [buy(1, 100, 4), iocSell(2, 100, 3)]);
    expect(out[1]).toEqual([accepted(2), fill(1, 2, 100, 3)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "---------
      BID 100 | #1:1"
    `);
  });

  it("8. market and IOC ids are burned too", () => {
    const book = makeBook();
    const out = run(book, [marketBuy(1, 1), iocSell(2, 100, 1), buy(1, 100, 1), buy(2, 100, 1)]);
    expect(out[2]).toEqual([rejectedDuplicate(1)]);
    expect(out[3]).toEqual([rejectedDuplicate(2)]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });
});
