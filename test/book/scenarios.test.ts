// Hand-written scenarios. Every scenario runs on BOTH books (reference + real).
// The inline snapshot is shared by both runs, so the two books must render identically.

import { describe, expect, it } from "vitest";
import {
  accepted,
  BOOKS,
  buy,
  cancel,
  cancelled,
  fill,
  rejectedDuplicate,
  rejectedUnknown,
  render,
  run,
  sell,
} from "../support/builders.js";

describe.each(BOOKS)("%s book - limit + cancel scenarios", (_name, makeBook) => {
  it("1. empty book renders as empty", () => {
    expect(render(makeBook())).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("2. no cross: orders rest on both sides", () => {
    const book = makeBook();
    expect(run(book, [buy(1, 99, 5), sell(2, 101, 3)])).toEqual([[accepted(1)], [accepted(2)]]);
    expect(render(book)).toMatchInlineSnapshot(`
      "ASK 101 | #2:3
      ---------
      BID  99 | #1:5"
    `);
  });

  it("3. simple cross: equal qty, both orders gone", () => {
    const book = makeBook();
    expect(run(book, [sell(1, 100, 5), buy(2, 100, 5)])).toEqual([[accepted(1)], [accepted(2), fill(1, 2, 100, 5)]]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("4. partial fill: taker bigger than maker, remainder rests", () => {
    const book = makeBook();
    expect(run(book, [sell(1, 100, 3), buy(2, 101, 5)])).toEqual([[accepted(1)], [accepted(2), fill(1, 2, 100, 3)]]);
    expect(render(book)).toMatchInlineSnapshot(`
      "---------
      BID 101 | #2:2"
    `);
  });

  it("5. partial fill: maker bigger than taker, maker keeps the rest", () => {
    const book = makeBook();
    expect(run(book, [sell(1, 100, 10), buy(2, 100, 4)])).toEqual([[accepted(1)], [accepted(2), fill(1, 2, 100, 4)]]);
    expect(render(book)).toMatchInlineSnapshot(`
      "ASK 100 | #1:6
      ---------"
    `);
  });

  it("6. taker sweeps several levels, best price first", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 102, 2), sell(2, 100, 2), sell(3, 101, 2), buy(4, 102, 5)]);
    expect(out[3]).toEqual([accepted(4), fill(2, 4, 100, 2), fill(3, 4, 101, 2), fill(1, 4, 102, 1)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "ASK 102 | #1:1
      ---------"
    `);
  });

  it("7. sweep stops at the taker's limit price", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 100, 2), sell(2, 103, 2), buy(3, 101, 5)]);
    expect(out[2]).toEqual([accepted(3), fill(1, 3, 100, 2)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "ASK 103 | #2:2
      ---------
      BID 101 | #3:3"
    `);
  });

  it("8. FIFO at the same price: earlier order fills first", () => {
    const book = makeBook();
    const out = run(book, [buy(1, 100, 3), buy(2, 100, 3), buy(3, 100, 3), sell(4, 100, 4)]);
    expect(out[3]).toEqual([accepted(4), fill(1, 4, 100, 3), fill(2, 4, 100, 1)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "---------
      BID 100 | #2:2 #3:3"
    `);
  });

  it("9. a partially filled maker keeps its place in the queue", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 100, 5), sell(2, 100, 5), buy(3, 100, 2), buy(4, 100, 4)]);
    expect(out[2]).toEqual([accepted(3), fill(1, 3, 100, 2)]);
    expect(out[3]).toEqual([accepted(4), fill(1, 4, 100, 3), fill(2, 4, 100, 1)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "ASK 100 | #2:4
      ---------"
    `);
  });

  it("10. a better price beats an earlier order", () => {
    const book = makeBook();
    const out = run(book, [buy(1, 99, 5), buy(2, 100, 5), sell(3, 99, 5)]);
    expect(out[2]).toEqual([accepted(3), fill(2, 3, 100, 5)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "--------
      BID 99 | #1:5"
    `);
  });

  it("11. an aggressive sell fills at the maker's (bid) price", () => {
    const book = makeBook();
    const out = run(book, [buy(1, 105, 2), sell(2, 100, 2)]);
    expect(out[1]).toEqual([accepted(2), fill(1, 2, 105, 2)]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("12. cancel after a partial fill reports only the remaining qty", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 100, 10), buy(2, 100, 4), cancel(1)]);
    expect(out[2]).toEqual([cancelled(1, 6)]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("13. cancel of an unknown id is rejected", () => {
    const book = makeBook();
    expect(run(book, [buy(1, 100, 1), cancel(42)])).toEqual([[accepted(1)], [rejectedUnknown(42)]]);
    expect(render(book)).toMatchInlineSnapshot(`
      "---------
      BID 100 | #1:1"
    `);
  });

  it("14. cancel of a fully filled or already cancelled order is rejected", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 100, 2), buy(2, 100, 2), cancel(1), buy(3, 98, 1), cancel(3), cancel(3)]);
    expect(out[2]).toEqual([rejectedUnknown(1)]);
    expect(out[4]).toEqual([cancelled(3, 1)]);
    expect(out[5]).toEqual([rejectedUnknown(3)]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("15. duplicate id is rejected, even after the first order is gone", () => {
    const book = makeBook();
    const out = run(book, [buy(1, 100, 1), buy(1, 101, 1), cancel(1), sell(1, 105, 1)]);
    expect(out).toEqual([[accepted(1)], [rejectedDuplicate(1)], [cancelled(1, 1)], [rejectedDuplicate(1)]]);
    expect(render(book)).toMatchInlineSnapshot(`"(empty book)"`);
  });

  it("16. cancel in the middle of a level keeps the rest of the queue in order", () => {
    const book = makeBook();
    run(book, [buy(1, 100, 1), buy(2, 100, 2), buy(3, 100, 3), buy(4, 99, 1), cancel(2)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "---------
      BID 100 | #1:1 #3:3
      BID  99 | #4:1"
    `);
    expect(book.apply(sell(5, 100, 2))).toEqual([accepted(5), fill(1, 5, 100, 1), fill(3, 5, 100, 1)]);
  });

  it("17. cancelling the last order of a non-best level removes that level", () => {
    const book = makeBook();
    run(book, [sell(1, 101, 1), sell(2, 103, 1), sell(3, 102, 1), cancel(3)]);
    expect(render(book)).toMatchInlineSnapshot(`
      "ASK 103 | #2:1
      ASK 101 | #1:1
      ---------"
    `);
  });
});
