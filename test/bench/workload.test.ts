// The benchmark workload is reproducible and shaped by its options, and the measured
// stream gives the same results on every book (so the benchmark compares like with like).

import { describe, expect, it } from "vitest";
import { DEFAULT_WORKLOAD, makeWorkload, prng } from "../../src/bench/workload.js";
import { OrderBook } from "../../src/book/orderBook.js";
import { ReferenceBook } from "../../src/reference/referenceBook.js";
import type { Book } from "../../src/domain/book.js";
import type { Price } from "../../src/domain/types.js";

const opts = { ...DEFAULT_WORKLOAD, n: 2_000, seed: 7, depth: 20, mid: 1_000 };

describe("benchmark workload", () => {
  it("same options give the same commands; another seed gives different ones", () => {
    expect(makeWorkload(opts)).toEqual(makeWorkload(opts));
    expect(makeWorkload({ ...opts, seed: 8 }).commands).not.toEqual(makeWorkload(opts).commands);
    expect([prng(1)(), prng(1)()]).toEqual([prng(1)(), prng(1)()]);
  });

  it("prefill puts perLevel orders on every level of both sides; prices stay inside the band", () => {
    const w = makeWorkload(opts);
    const book = new OrderBook();
    for (const c of w.prefill) book.apply(c);
    const s = book.snapshot();
    expect(s.bids.map((l) => l.price)).toEqual(Array.from({ length: 20 }, (_, i) => 999 - i));
    expect(s.asks.map((l) => l.price)).toEqual(Array.from({ length: 20 }, (_, i) => 1_001 + i));
    expect(s.bids.every((l) => l.orders.length === opts.perLevel) && s.asks.every((l) => l.orders.length === opts.perLevel)).toBe(true);
    for (const c of w.commands) if (c.type === "NewLimit") expect(Math.abs(c.price - opts.mid)).toBeLessThanOrEqual(opts.depth);
  });

  it("cancel ratio and cross ratio shape the stream", () => {
    const count = (o: typeof opts) => {
      const w = makeWorkload(o);
      const cancels = w.commands.filter((c) => c.type === "Cancel").length;
      const crossing = w.commands.filter((c) => c.type === "NewLimit" && (c.side === "Buy" ? c.price > o.mid : c.price < o.mid)).length;
      return { cancels, crossing };
    };
    expect(count({ ...opts, cancelRatio: 0, crossRatio: 0 })).toEqual({ cancels: 0, crossing: 0 });
    expect(count({ ...opts, cancelRatio: 1 }).cancels).toBe(opts.n);
    const mixed = count({ ...opts, cancelRatio: 0.3, crossRatio: 0.5 });
    expect(mixed.cancels / opts.n).toBeGreaterThan(0.25);
    expect(mixed.cancels / opts.n).toBeLessThan(0.35);
    expect(mixed.crossing / (opts.n - mixed.cancels)).toBeGreaterThan(0.45);
    expect(mixed.crossing / (opts.n - mixed.cancels)).toBeLessThan(0.55);
  });

  it("bad options are errors", () => {
    expect(() => makeWorkload({ ...opts, depth: 1_000 })).toThrow("depth 1000 does not fit below mid 1000");
    expect(() => makeWorkload({ ...opts, cancelRatio: 1.5 })).toThrow("ratios must be in [0, 1]");
  });

  it("the measured stream gives identical outputs on the sorted array, the tick ladder and the reference book", () => {
    const w = makeWorkload(opts);
    const books: Book[] = [new OrderBook(), new OrderBook({ kind: "ladder", lo: 980 as Price, hi: 1_020 as Price }), new ReferenceBook()];
    const outputs = books.map((b) => [...w.prefill, ...w.commands].map((c) => JSON.stringify(b.apply(c))));
    expect(outputs[1]).toEqual(outputs[0]);
    expect(outputs[2]).toEqual(outputs[0]);
    expect(books[1]?.snapshot()).toEqual(books[0]?.snapshot());
  });
});
