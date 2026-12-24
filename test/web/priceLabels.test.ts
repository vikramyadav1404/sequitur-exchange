import { describe, expect, it } from "vitest";
import { priceLabels } from "../../web/src/components/priceLabels.js";

describe("the prices beside the chart", () => {
  it("are the highest, one in the middle and the lowest", () => {
    expect(priceLabels(96, 104)).toEqual([104, 100, 96]);
    expect(priceLabels(96, 99)).toEqual([99, 98, 96]);
  });

  // The price is the key of its line on the page. If two lines have the same key, React leaves old ones there when the prices change.
  it("are there once each, also if all trades had one price, or two prices beside each other (B45)", () => {
    expect(priceLabels(99, 99)).toEqual([99]);
    expect(priceLabels(99, 100)).toEqual([100, 99]);
    for (let lowest = 1; lowest <= 20; lowest++) {
      for (let highest = lowest; highest <= lowest + 20; highest++) {
        const labels = priceLabels(lowest, highest);
        expect(new Set(labels).size, `from ${lowest} to ${highest}`).toBe(labels.length);
        expect([labels[0], labels.at(-1)]).toEqual([highest, lowest]);
      }
    }
  });
});
