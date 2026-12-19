import { describe, expect, it } from "vitest";
import { cancel, fill, resting } from "../../src/book/lifecycle.js";

describe("order lifecycle transitions (D21)", () => {
  it("Resting -> PartiallyFilled -> Filled", () => {
    const a = fill(resting(5), 2);
    expect(a).toEqual({ kind: "PartiallyFilled", remaining: 3, filled: 2 });
    if (a.kind !== "PartiallyFilled") throw new Error("unreachable");
    expect(fill(a, 3)).toEqual({ kind: "Filled", filled: 5 });
  });

  it("Resting -> Filled in one go", () => {
    expect(fill(resting(4), 4)).toEqual({ kind: "Filled", filled: 4 });
  });

  it("cancel reports what was still resting and what had filled", () => {
    expect(cancel(resting(4))).toEqual({ kind: "Cancelled", cancelled: 4, filled: 0 });
    const a = fill(resting(4), 1);
    if (a.kind !== "PartiallyFilled") throw new Error("unreachable");
    expect(cancel(a)).toEqual({ kind: "Cancelled", cancelled: 3, filled: 1 });
  });

  it("a fill outside 1..remaining is a bug and throws", () => {
    expect(() => fill(resting(2), 3)).toThrow("fill of 3 on an order with 2 remaining");
    expect(() => fill(resting(2), 0)).toThrow();
    expect(() => resting(0)).toThrow("resting qty must be a positive integer, got 0");
  });
});
