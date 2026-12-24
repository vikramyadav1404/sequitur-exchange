// What the server needs for a market that gets older and older (D68).

import { describe, expect, it } from "vitest";
import { BigMap } from "../../src/server/bigMap.js";
import { CHECK_EVERY, checkEvery, IDS_PER_CHECK } from "../../src/server/market.js";

describe("checkEvery", () => {
  it("is always the first interval times a power of two, and the ids that are hashed per event stay below a limit", () => {
    expect([0, 1, IDS_PER_CHECK, IDS_PER_CHECK + 1, 2 * IDS_PER_CHECK, 2 * IDS_PER_CHECK + 1].map(checkEvery)).toEqual([25, 25, 25, 50, 50, 100]);
    let before = 0;
    for (let ids = 1; ids < 1e12; ids = Math.ceil(ids * 1.3)) {
      const every = checkEvery(ids);
      expect(Math.log2(every / CHECK_EVERY) % 1).toBe(0);
      expect(every).toBeGreaterThanOrEqual(before);
      expect(ids / every).toBeLessThanOrEqual(IDS_PER_CHECK / CHECK_EVERY);
      before = every;
    }
  });
});

describe("BigMap", () => {
  it("answers like one Map, over any number of parts", () => {
    const map = new BigMap<string, number>(10);
    expect(map.get("a")).toBeUndefined();
    for (let i = 0; i < 95; i++) map.add(`k${i}`, i);
    for (let i = 0; i < 95; i++) expect(map.get(`k${i}`)).toBe(i);
    expect(map.get("k95")).toBeUndefined();
    map.add("k3", 300); // the newest value counts, as in a Map
    expect(map.get("k3")).toBe(300);
    expect((map as unknown as { parts: Map<string, number>[] }).parts.map((p) => p.size)).toEqual([...new Array<number>(9).fill(10), 6]); // none is larger than told
  });
});
