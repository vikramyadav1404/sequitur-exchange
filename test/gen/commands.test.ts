// The generators themselves: a property is only as good as the sequences it sees.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { OrderBook } from "../../src/book/orderBook.js";
import { commandsArb, engineCommandsArb } from "./commands.js";

describe("command generators", () => {
  const sample = <T>(arb: fc.Arbitrary<T>): T[] => {
    const seen: T[] = [];
    fc.assert(fc.property(arb, (x) => void seen.push(x)), { numRuns: 200, seed: 1 }); // like a real property run
    return seen;
  };

  it("really make long sequences, not only short ones", () => {
    for (const [arb, max] of [[commandsArb({}, 60), 60], [commandsArb({}, 80), 80], [engineCommandsArb(40), 41]] as const) {
      const lengths = sample(arb as fc.Arbitrary<unknown[]>).map((c) => c.length);
      expect(Math.max(...lengths)).toBeGreaterThan(max * 0.9);
      expect(lengths.filter((n) => n > max / 2).length).toBeGreaterThan(40);
    }
  });

  it("build books with several levels and queues, and trade", () => {
    let deepest = 0;
    let longestQueue = 0;
    let fills = 0;
    for (const cmds of sample(commandsArb())) {
      const book = new OrderBook();
      for (const c of cmds) {
        fills += book.apply(c).filter((o) => o.type === "Fill").length;
        const { bids, asks } = book.snapshot();
        deepest = Math.max(deepest, bids.length, asks.length);
        longestQueue = Math.max(longestQueue, ...[...bids, ...asks].map((l) => l.orders.length));
      }
    }
    expect(deepest).toBeGreaterThanOrEqual(5);
    expect(longestQueue).toBeGreaterThanOrEqual(4);
    expect(fills).toBeGreaterThan(500);
  });
});
