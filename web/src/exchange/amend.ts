// The form that changes one of your orders. Its quantity is the whole order, with what it has filled (D87). Somebody can trade with the
// order while you write, or while your change is on its way; it then has less left, but it never fills more than you ask for.

import { err, ok, price, qty, type Command, type OrderId, type Price, type Qty, type Result } from "../../../src/domain/types.js";

type Order = { readonly orderId: OrderId; readonly price: number; readonly qty: number; readonly filled: number };

export type AmendForm = {
  readonly id: OrderId;
  readonly price: string;
  readonly whole: string;
  /** What the order had when the form was opened. Only what is different from that is sent. */
  readonly had: { readonly price: number; readonly whole: number };
  readonly error?: string | undefined;
};

export function openAmend(o: Order): AmendForm {
  const whole = o.filled + o.qty;
  return { id: o.orderId, price: String(o.price), whole: String(whole), had: { price: o.price, whole } };
}

/** An empty field keeps what the order has. */
export function amendCommand(form: AmendForm): Result<Command> {
  const isNew = (text: string, had: number) => text.trim() !== "" && Number(text) !== had;
  let newPrice: Price | undefined;
  let newTotalQty: Qty | undefined;
  if (isNew(form.price, form.had.price)) {
    const p = price(Number(form.price));
    if (!p.ok) return p;
    newPrice = p.value;
  }
  if (isNew(form.whole, form.had.whole)) {
    const q = qty(Number(form.whole));
    if (!q.ok) return q;
    newTotalQty = q.value;
  }
  if (newPrice === undefined && newTotalQty === undefined) return err("Change the price or the quantity");
  return ok({ type: "Amend", orderId: form.id, ...(newPrice === undefined ? {} : { newPrice }), ...(newTotalQty === undefined ? {} : { newTotalQty }) });
}

/** What the change will do, as far as it can be said before it arrives. */
export function amendHint(form: AmendForm, now: Order): string {
  const whole = Number(form.whole);
  if (qty(whole).ok && whole <= now.filled) return `${now.filled} are filled already and stay filled. The rest will be cancelled.`;
  const counts = now.filled > 0 ? `The quantity is the whole order, with the ${now.filled} that are filled. ` : "";
  return `${counts}Same price and less quantity keeps your place; a new price or more quantity goes to the back.`;
}
