// Domain types for Sequitur.
// Prices and quantities are integers (see D1 in DECISIONS.md)

// ---------- Result ----------

export type Result<T, E = string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

// ---------- Branded primitives ----------

declare const brand: unique symbol;

/** A number that the compiler treats as a distinct type. Only a constructor below can make one. */
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type Price = Brand<number, "Price">; // ticks, > 0
export type Qty = Brand<number, "Qty">; // lots, > 0
export type OrderId = Brand<number, "OrderId">; // > 0
export type SeqNo = Brand<number, "SeqNo">; // >= 0 (0 = nothing sequenced yet)

const isPositiveInt = (n: number): boolean => Number.isSafeInteger(n) && n > 0;
const isNonNegativeInt = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

export function price(n: number): Result<Price> {
  return isPositiveInt(n) ? ok(n as Price) : err(`invalid price: ${n} (must be a positive integer)`);
}

export function qty(n: number): Result<Qty> {
  return isPositiveInt(n) ? ok(n as Qty) : err(`invalid qty: ${n} (must be a positive integer)`);
}

export function orderId(n: number): Result<OrderId> {
  return isPositiveInt(n) ? ok(n as OrderId) : err(`invalid orderId: ${n} (must be a positive integer)`);
}

export function seqNo(n: number): Result<SeqNo> {
  return isNonNegativeInt(n) ? ok(n as SeqNo) : err(`invalid seqNo: ${n} (must be a non-negative integer)`);
}

// ---------- Side ----------

export type Side = "Buy" | "Sell";

// ---------- Commands (input to the book) ----------

export type NewLimit = {
  readonly type: "NewLimit";
  readonly orderId: OrderId;
  readonly side: Side;
  readonly price: Price;
  readonly qty: Qty;
};

export type Cancel = {
  readonly type: "Cancel";
  readonly orderId: OrderId;
};

/** Takes whatever liquidity is there at any price. Never rests. */
export type NewMarket = {
  readonly type: "NewMarket";
  readonly orderId: OrderId;
  readonly side: Side;
  readonly qty: Qty;
};

/** Immediate-or-cancel: matches up to `price`, then the rest is cancelled. Never rests. */
export type NewIOC = {
  readonly type: "NewIOC";
  readonly orderId: OrderId;
  readonly side: Side;
  readonly price: Price;
  readonly qty: Qty;
};

export type Command = NewLimit | NewMarket | NewIOC | Cancel;

/** Commands that create a new order (everything except Cancel). */
export type NewOrder = NewLimit | NewMarket | NewIOC;

// ---------- Outputs (what the book emits) ----------

export type Accepted = { readonly type: "Accepted" };

/** Shared reject strings, so both books return exactly the same output. */
export const RejectReason = {
  DuplicateOrderId: "duplicate orderId",
  UnknownOrderId: "unknown orderId",
} as const;
export type RejectReason = (typeof RejectReason)[keyof typeof RejectReason];

export type Rejected = {
  readonly type: "Rejected";
  readonly reason: RejectReason;
};

export type Fill = {
  readonly type: "Fill";
  readonly makerId: OrderId;
  readonly takerId: OrderId;
  readonly price: Price;
  readonly qty: Qty;
};

export type Cancelled = {
  readonly type: "Cancelled";
  readonly orderId: OrderId;
  readonly remainingQty: Qty;
};

export type Output = Accepted | Rejected | Fill | Cancelled;

// ---------- Sequenced events (what the log stores and the engine consumes) ----------

/** A command after the sequencer has given it a place in the total order. */
export type SequencedEvent = {
  readonly seq: SeqNo; // 1, 2, 3, ... with no gaps
  readonly ts: number; // integer ms from the injected clock; informational only, never used for matching
  readonly command: Command;
};

// ---------- Small pure helpers ----------

export const opposite = (side: Side): Side => (side === "Buy" ? "Sell" : "Buy");

/**
 * Can a taker on `takerSide` with limit `limit` trade against a maker at `makerPrice`?
 * `limit === undefined` means a market order (no price limit).
 */
export function crosses(takerSide: Side, limit: Price | undefined, makerPrice: Price): boolean {
  if (limit === undefined) return true;
  return takerSide === "Buy" ? makerPrice <= limit : makerPrice >= limit;
}

// ---------- Exhaustiveness helper ----------

/** Put this in the `default` branch of every switch over a union. If a case is missing, it won't compile. */
export function assertNever(x: never): never {
  throw new Error(`unreachable: ${JSON.stringify(x)}`);
}
