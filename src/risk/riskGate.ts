// PRE-TRADE RISK GATE (D32, D33). Pure: no clock, no randomness, no I/O.
//
// It sits in front of the order book, inside the engine step: the book never sees an order the gate
// rejects, and the book has no risk logic. Checks, for new orders and amends:
//   1. max order qty      - per participant (default limit, or an override for that participant); an amend that names the whole order
//                           is measured by that, so an order can't get beyond the limit in several steps (D87)
//   2. price collar       - a priced order must be within `collarTicks` of the last trade price
//                           (no check before the first trade; market orders have no price to check)
//   3. max abs position   - for a buy order:  position + open buy qty + this qty <= max
//                           for a sell order: position - open sell qty - this qty >= -max
//                           So nobody gets beyond the limit, even if every open order fills. Whoever is beyond it already
//                           (because it was lowered) can always come back, in steps of any size (D70).
//                           Without a limit it is LARGEST_POSITION, so that every position stays exact (D74).
// Its state (config, positions, last trade price) changes only through logged events, so replay is exact.

import type { OrderBook } from "../book/orderBook.js";
import {
  leftAfter,
  RejectReason,
  type Amend,
  type NewOrder,
  type Output,
  type ParticipantId,
  type Price,
  type RiskConfig,
  type RiskLimits,
  type Side,
} from "../domain/types.js";

/** 2^53 - 1, the largest limit that can be set. Beyond it numbers are rounded, so it also holds for whoever has no limit (D74). */
export const LARGEST_POSITION = Number.MAX_SAFE_INTEGER;

export type RiskState = {
  readonly config: RiskConfig;
  readonly positions: ReadonlyMap<ParticipantId, number>; // + long, - short, in lots; 0 entries are dropped
  readonly lastTradePrice: Price | undefined;
};

export const initialRisk = (): RiskState => ({ config: {}, positions: new Map(), lastTradePrice: undefined });

/** The limits for one participant: its override fields win over the defaults. */
export function limitsFor(config: RiskConfig, participant: ParticipantId): RiskLimits {
  const o = config.overrides?.find((x) => x.participant === participant);
  const maxOrderQty = o?.maxOrderQty ?? config.maxOrderQty;
  const maxAbsPosition = o?.maxAbsPosition ?? config.maxAbsPosition;
  return { ...(maxOrderQty === undefined ? {} : { maxOrderQty }), ...(maxAbsPosition === undefined ? {} : { maxAbsPosition }) };
}

/** The lots of one side that a participant has open outside the book: at-auction orders that wait for the uncross (D43). */
export type Waiting = (participant: ParticipantId, side: Side) => readonly number[];
const NOBODY_WAITS: Waiting = () => [];

/** What the gate looks at. */
type Request = {
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly qty: number; // what would be open
  readonly size: number; // what the max order qty is about
  readonly price: Price | undefined; // undefined: a market order, or an amend that keeps its price
  readonly except: number | undefined; // an amended order: its own open lots are replaced, not added
};

/** Undefined for an amend of an order that is not resting: the book refuses it as unknown. */
function requestOf(cmd: NewOrder | Amend, book: OrderBook): Request | undefined {
  if (cmd.type !== "Amend") {
    return { participant: cmd.participant, side: cmd.side, qty: cmd.qty, size: cmd.qty, price: cmd.type === "NewMarket" ? undefined : cmd.price, except: undefined };
  }
  const o = book.restingOrder(cmd.orderId);
  if (o === undefined) return undefined;
  const qty = leftAfter(cmd, o.qty, book.filledOf(cmd.orderId));
  return { participant: o.participant, side: o.side, qty, size: cmd.newTotalQty ?? qty, price: cmd.newPrice, except: cmd.orderId };
}

/** Has the order filled all that this amend asks for? Then the amend is a cancel, and those are never refused because of a limit (D32, D87). */
export function endsOrder(cmd: Amend, book: OrderBook): boolean {
  const r = requestOf(cmd, book);
  return r !== undefined && r.qty <= 0;
}

/**
 * How far the participant would get in the direction of this order if it and all of his open orders of the same side filled: the
 * position for a buy order, and the position with the other sign for a sell order. Negative: still on the other side.
 *
 * The sum begins with the position, and everything else is added to it. So it is exact as long as it is not above a limit, for
 * every limit up to 2^53 - 1, although the open lots alone can be more than that.
 */
function reach(risk: RiskState, r: Request, book: OrderBook, waiting: Waiting): number {
  const position = risk.positions.get(r.participant) ?? 0;
  let sum = book.openQty(r.participant, r.side, r.except, r.side === "Buy" ? position : -position); // goes through all of his open orders
  for (const lots of waiting(r.participant, r.side)) sum += lots;
  return sum + r.qty;
}

/**
 * Is the limit so far away that nobody has to look at his open orders? If every order in the book were his, and as large as the
 * largest one, he would still be within it. A sum that is too large to be exact is not rounded to one within a limit.
 */
function isFar(max: number, risk: RiskState, r: Request, book: OrderBook, waiting: Waiting): boolean {
  let most = Math.abs(risk.positions.get(r.participant) ?? 0) + book.restingCount() * book.largestQty() + r.qty;
  for (const lots of waiting(r.participant, r.side)) most += lots;
  return most <= max;
}

/** Returns the reject reason, or undefined if the order may go to the book. */
export function checkOrder(risk: RiskState, cmd: NewOrder | Amend, book: OrderBook, waiting = NOBODY_WAITS): RejectReason | undefined {
  const r = requestOf(cmd, book);
  if (r === undefined || r.qty <= 0) return undefined; // unknown, or nothing would be left that could trade
  const limits = limitsFor(risk.config, r.participant);
  if (limits.maxOrderQty !== undefined && r.size > limits.maxOrderQty) return RejectReason.RiskMaxOrderQty;

  const collar = risk.config.collarTicks;
  if (collar !== undefined && r.price !== undefined && risk.lastTradePrice !== undefined) {
    if (Math.abs(r.price - risk.lastTradePrice) > collar) return RejectReason.RiskPriceCollar;
  }

  // A buy order can only break the limit for long positions, and a sell order the one for short ones (D32, D70).
  const max = limits.maxAbsPosition ?? LARGEST_POSITION;
  if (!isFar(max, risk, r, book, waiting) && reach(risk, r, book, waiting) > max) return RejectReason.RiskPosition;
  return undefined;
}

/** Has this participant no position limit of his own and no general one? Versions before D74 then refused nothing. */
export function hasNoLimit(risk: RiskState, cmd: NewOrder | Amend, book: OrderBook): boolean {
  const r = requestOf(cmd, book);
  return r !== undefined && limitsFor(risk.config, r.participant).maxAbsPosition === undefined;
}

/**
 * Did versions before D70 refuse this order because of the position limit, although the rule allows it? They looked at both
 * sides of the limit. So they also refused an order that brings somebody back who is beyond it, if it does not bring him all the way.
 */
export function wasRefusedBefore(risk: RiskState, cmd: NewOrder | Amend, book: OrderBook, waiting = NOBODY_WAITS): boolean {
  const r = requestOf(cmd, book);
  const max = r && limitsFor(risk.config, r.participant).maxAbsPosition;
  if (r === undefined || max === undefined || Math.abs(risk.positions.get(r.participant) ?? 0) <= max) return false; // almost always
  return reach(risk, r, book, waiting) < -max && checkOrder(risk, cmd, book, waiting) === undefined;
}

/**
 * Update positions and the last trade price from one event's outputs. `takerSide` is the side of
 * the aggressing order (the new order, or the amended order); maker participants come from the book.
 * Like the book, the positions of `risk` are changed in place (D79): a copy of them for every trade would be work for every
 * trader that there is. Whoever wants to keep the old ones takes `copyOf` first, as `step` does.
 */
export function afterOutputs(risk: RiskState, outputs: readonly Output[], takerSide: Side | undefined, book: OrderBook): RiskState {
  const positions = risk.positions as Map<ParticipantId, number>;
  let last = risk.lastTradePrice;
  for (const o of outputs) {
    if (o.type !== "Fill") continue;
    // An auction fill has no aggressor; by convention takerId is the buy order (D43).
    const side = o.auction === true ? "Buy" : takerSide;
    if (side === undefined) throw new Error("a Fill without a taker side"); // impossible by construction
    const taker = book.ownerOf(o.takerId);
    const maker = book.ownerOf(o.makerId);
    if (taker === undefined || maker === undefined) throw new Error(`unknown owner for fill ${o.makerId}/${o.takerId}`);
    const signed = side === "Buy" ? o.qty : -o.qty;
    bump(positions, taker, signed);
    bump(positions, maker, -signed);
    last = o.price;
  }
  return last === risk.lastTradePrice ? risk : { ...risk, lastTradePrice: last };
}

/** The same state with positions of its own. */
export const copyOf = (risk: RiskState): RiskState => ({ ...risk, positions: new Map(risk.positions) });

function bump(m: Map<ParticipantId, number>, who: ParticipantId, by: number): void {
  const v = (m.get(who) ?? 0) + by;
  if (v === 0) m.delete(who);
  else m.set(who, v);
}

/** Canonical, order-independent form for the state hash. */
export function canonicalRisk(risk: RiskState): unknown {
  const c = risk.config;
  const overrides = [...(c.overrides ?? [])]
    .sort((a, b) => (a.participant < b.participant ? -1 : a.participant > b.participant ? 1 : 0))
    .map((o) => [o.participant, o.maxOrderQty ?? null, o.maxAbsPosition ?? null]);
  const positions = [...risk.positions.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    config: [c.collarTicks ?? null, c.maxOrderQty ?? null, c.maxAbsPosition ?? null, overrides],
    positions,
    lastTradePrice: risk.lastTradePrice ?? null,
  };
}

type Limit = number | null;
type Canonical = {
  config: [collar: Limit, qty: Limit, position: Limit, overrides: [ParticipantId, qty: Limit, position: Limit][]];
  positions: [ParticipantId, number][];
  lastTradePrice: Price | null;
};

/** Inverse of canonicalRisk (for snapshots). */
export function riskFromCanonical(c: unknown): RiskState {
  const { config, positions, lastTradePrice } = c as Canonical;
  const [collarTicks, maxOrderQty, maxAbsPosition, overrides] = config;
  const limits = (q: Limit, a: Limit): RiskLimits => ({ ...(q === null ? {} : { maxOrderQty: q }), ...(a === null ? {} : { maxAbsPosition: a }) });
  return {
    config: {
      ...(collarTicks === null ? {} : { collarTicks }),
      ...limits(maxOrderQty, maxAbsPosition),
      ...(overrides.length === 0 ? {} : { overrides: overrides.map(([participant, q, a]) => ({ participant, ...limits(q, a) })) }),
    },
    positions: new Map(positions),
    lastTradePrice: lastTradePrice ?? undefined,
  };
}
