import { describe, expect, it } from "vitest";
import { orderId, price, qty, seqNo } from "../../src/domain/types.js";

describe("validating constructors", () => {
  it("accept positive integers", () => {
    expect(price(100)).toEqual({ ok: true, value: 100 });
    expect(qty(1)).toEqual({ ok: true, value: 1 });
    expect(orderId(7)).toEqual({ ok: true, value: 7 });
  });

  it("reject zero, negatives, floats, NaN and unsafe integers without throwing", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(price(bad).ok).toBe(false);
      expect(qty(bad).ok).toBe(false);
      expect(orderId(bad).ok).toBe(false);
    }
  });

  it("seqNo allows 0 but rejects negatives and floats", () => {
    expect(seqNo(0)).toEqual({ ok: true, value: 0 });
    expect(seqNo(-1).ok).toBe(false);
    expect(seqNo(0.5).ok).toBe(false);
  });

  it("returns a readable error message", () => {
    const r = qty(0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("qty");
  });
});
