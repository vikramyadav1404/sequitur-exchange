// ORDER LIFECYCLE AS TYPES (D21).
//
//   Resting --fill (part)--> PartiallyFilled --fill (part)--> PartiallyFilled
//      |  +--fill (all)--> Filled                  |  +--fill (all)--> Filled
//      +--cancel--> Cancelled                      +--cancel--> Cancelled
//
// Only LiveState (Resting | PartiallyFilled) can be filled or cancelled. A finished state
// (Filled | Cancelled) has no transition, so "cancel a finished order" does not type-check
// (see test/book/lifecycle.typetest.ts). The real book stores only LiveState on its nodes.

export type Resting = { readonly kind: "Resting"; readonly remaining: number };
export type PartiallyFilled = { readonly kind: "PartiallyFilled"; readonly remaining: number; readonly filled: number };
export type Filled = { readonly kind: "Filled"; readonly filled: number };
export type CancelledState = { readonly kind: "Cancelled"; readonly cancelled: number; readonly filled: number };

/** States an order can be in while it sits in the book. */
export type LiveState = Resting | PartiallyFilled;
/** States after the order left the book. Nothing can happen to them any more. */
export type FinishedState = Filled | CancelledState;

export function resting(qty: number): Resting {
  if (!Number.isSafeInteger(qty) || qty <= 0) throw new Error(`resting qty must be a positive integer, got ${qty}`);
  return { kind: "Resting", remaining: qty };
}

const filledSoFar = (s: LiveState): number => (s.kind === "Resting" ? 0 : s.filled);

/** Fill `qty` lots of a live order. `qty` must be in 1..remaining (anything else is a bug in the caller). */
export function fill(s: LiveState, qty: number): PartiallyFilled | Filled {
  if (!Number.isSafeInteger(qty) || qty <= 0 || qty > s.remaining) {
    throw new Error(`fill of ${qty} on an order with ${s.remaining} remaining`);
  }
  const filled = filledSoFar(s) + qty;
  const remaining = s.remaining - qty;
  return remaining === 0 ? { kind: "Filled", filled } : { kind: "PartiallyFilled", remaining, filled };
}

/** Cancel a live order. Whatever was still resting becomes `cancelled`. */
export function cancel(s: LiveState): CancelledState {
  return { kind: "Cancelled", cancelled: s.remaining, filled: filledSoFar(s) };
}

/**
 * Give a live order a new remaining qty (Amend, or a DecrementAndCancel reduction), and count
 * `alsoFilled` more lots as filled (an amended order that traded as a taker). Stays live.
 */
export function resize(s: LiveState, remaining: number, alsoFilled = 0): LiveState {
  if (!Number.isSafeInteger(remaining) || remaining <= 0) throw new Error(`resize to ${remaining}: a live order needs qty > 0`);
  const filled = filledSoFar(s) + alsoFilled;
  return filled === 0 ? { kind: "Resting", remaining } : { kind: "PartiallyFilled", remaining, filled };
}
