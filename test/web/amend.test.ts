import { describe, expect, it } from "vitest";
import type { OrderId } from "../../src/domain/types.js";
import { amendCommand, amendHint, openAmend } from "../../web/src/exchange/amend.js";

const order = (left: number, filled: number, price = 100) => ({ orderId: 7 as OrderId, price, qty: left, filled });

describe("the form that changes an order", () => {
  it("shows the price and the whole order, with what is filled", () => {
    expect(openAmend(order(6, 4))).toEqual({ id: 7, price: "100", whole: "10", had: { price: 100, whole: 10 } });
  });

  // The order fills while the form is open. What the form shows was right when it was opened, and it still is what the trader wants.
  it("sends only what was changed, whatever has been filled since it was opened (B46)", () => {
    const form = openAmend(order(10, 0));
    expect(amendCommand({ ...form, price: "101" })).toStrictEqual({ ok: true, value: { type: "Amend", orderId: 7, newPrice: 101 } });
    expect(amendCommand({ ...form, whole: "8" })).toStrictEqual({ ok: true, value: { type: "Amend", orderId: 7, newTotalQty: 8 } });
    expect(amendCommand({ ...form, price: " 101 ", whole: "12" })).toStrictEqual({ ok: true, value: { type: "Amend", orderId: 7, newPrice: 101, newTotalQty: 12 } });
    expect(amendCommand({ ...form, price: "", whole: "8" })).toStrictEqual({ ok: true, value: { type: "Amend", orderId: 7, newTotalQty: 8 } });
    expect(amendCommand({ ...form, price: "99", whole: " " })).toStrictEqual({ ok: true, value: { type: "Amend", orderId: 7, newPrice: 99 } });
  });

  it("sends nothing if nothing is new", () => {
    const form = openAmend(order(6, 4));
    for (const f of [form, { ...form, price: "", whole: "" }, { ...form, price: "100.0", whole: "010" }]) expect(amendCommand(f)).toEqual({ ok: false, error: "Change the price or the quantity" });
  });

  it("refuses what is no price and no quantity", () => {
    const form = openAmend(order(10, 0));
    for (const text of ["0", "-1", "1.5", "abc", "9007199254740993"]) {
      expect(amendCommand({ ...form, price: text }), text).toMatchObject({ ok: false, error: expect.stringContaining("invalid price") });
      expect(amendCommand({ ...form, whole: text }), text).toMatchObject({ ok: false, error: expect.stringContaining("invalid qty") });
    }
  });

  it("says that the rest will be cancelled as soon as so many are filled", () => {
    const form = { ...openAmend(order(10, 0)), whole: "8" };
    const place = "Same price and less quantity keeps your place; a new price or more quantity goes to the back.";
    expect(amendHint(form, order(10, 0))).toBe(place);
    expect(amendHint(form, order(3, 7))).toBe(`The quantity is the whole order, with the 7 that are filled. ${place}`);
    for (const filled of [8, 9]) expect(amendHint(form, order(10 - filled, filled))).toBe(`${filled} are filled already and stay filled. The rest will be cancelled.`);
    for (const whole of ["", "0", "x"]) expect(amendHint({ ...form, whole }, order(3, 7))).toContain(place); // no quantity yet
  });
});
