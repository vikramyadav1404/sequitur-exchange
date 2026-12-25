import { describe, expect, it } from "vitest";
import { cancel, fill, resize, resting } from "../../src/book/lifecycle.js";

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

describe("resize (amend, DecrementAndCancel)", () => {
  it("keeps the kind and the filled count, and adds lots that filled meanwhile", () => {
    expect(resize(resting(5), 2)).toEqual({ kind: "Resting", remaining: 2 });
    expect(resize(resting(5), 9, 3)).toEqual({ kind: "PartiallyFilled", remaining: 9, filled: 3 });
    const a = fill(resting(5), 2);
    if (a.kind !== "PartiallyFilled") throw new Error("unreachable");
    expect(resize(a, 7)).toEqual({ kind: "PartiallyFilled", remaining: 7, filled: 2 });
    expect(resize(a, 1, 4)).toEqual({ kind: "PartiallyFilled", remaining: 1, filled: 6 });
  });

  it("what is filled is counted up to the largest number and no further (D87)", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const a = resize(resting(5), 9, max - 3);
    expect(a).toEqual({ kind: "PartiallyFilled", remaining: 9, filled: max - 3 });
    expect(fill(a, 3)).toEqual({ kind: "PartiallyFilled", remaining: 6, filled: max });
    expect(fill(a, 4)).toEqual({ kind: "PartiallyFilled", remaining: 5, filled: max });
    expect(fill(a, 9)).toEqual({ kind: "Filled", filled: max });
    expect(resize(a, 1, 5)).toEqual({ kind: "PartiallyFilled", remaining: 1, filled: max });
  });

  it("a live order can't be resized to 0 or less", () => {
    expect(() => resize(resting(5), 0)).toThrow("resize to 0: a live order needs qty > 0");
    expect(() => resize(resting(5), -1)).toThrow("resize to -1");
    expect(() => resize(resting(5), 1.5)).toThrow("resize to 1.5");
  });
});
