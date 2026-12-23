import { describe, expect, it } from "vitest";
import { orderId, price, qty, ref, seqNo } from "../../src/domain/types.js";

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

  it("a ref is 1 to 32 letters, digits, _ or -", () => {
    for (const good of ["a", "Z", "0", "_", "-", "k7Qz_-", "a".repeat(32)]) expect(ref(good)).toEqual({ ok: true, value: good });
    for (const bad of ["", " a", "a ", "a.b", "a/b", "a\n", "\u00e9", "a".repeat(33), 5, null, undefined, ["a"]]) expect(ref(bad).ok).toBe(false);
    expect(ref("a b")).toEqual({ ok: false, error: 'invalid ref: "a b" (1-32 letters, digits, _ or -)' });
  });

  it("returns a readable error message", () => {
    const r = qty(0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("qty");
  });
});
