// PRE-TRADE RISK GATE (D32, D33). Pure: no clock, no randomness, no I/O.
//
// It sits in front of the order book, inside the engine step: the book never sees an order the gate
// rejects, and the book has no risk logic. Checks, for new orders and amends:
//   1. max order qty      - per participant (default limit, or an override for that participant)
//   2. price collar       - a priced order must be within `collarTicks` of the last trade price
//                           (no check before the first trade; market orders have no price to check)
//   3. max abs position   - position + open buy qty + this qty <= max (buy side), and
//                           position - open sell qty - this qty >= -max (sell side),
//                           i.e. even if every open order filled, |position| would stay within max.
// Its state (config, positions, last trade price) changes only through logged events, so replay is exact.

import type { OrderBook } from "../book/orderBook.js";
import {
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

/**
 * Returns the reject reason, or undefined if the order may go to the book. `extraOpen` adds open qty the
 * book does not hold (at-auction orders waiting for the uncross, D43).
 */
export function checkOrder(
  risk: RiskState,
  cmd: NewOrder | Amend,
  book: OrderBook,
  extraOpen: (participant: ParticipantId, side: Side) => number = () => 0,
): RejectReason | undefined {
  let participant: ParticipantId;
  let side: Side;
  let qty: number;
  let price: Price | undefined;
  let except: number | undefined; // an amended order's own open qty is replaced, not added
  if (cmd.type === "Amend") {
    const o = book.restingOrder(cmd.orderId);
    if (o === undefined) return undefined; // not resting: the book rejects it as unknown
    participant = o.participant;
    side = o.side;
    qty = cmd.newQty ?? o.qty;
    price = cmd.newPrice; // only a new price is checked against the collar
    except = cmd.orderId;
  } else {
    participant = cmd.participant;
    side = cmd.side;
    qty = cmd.qty;
    price = cmd.type === "NewMarket" ? undefined : cmd.price;
  }

  const limits = limitsFor(risk.config, participant);
  if (limits.maxOrderQty !== undefined && qty > limits.maxOrderQty) return RejectReason.RiskMaxOrderQty;

  const collar = risk.config.collarTicks;
  if (collar !== undefined && price !== undefined && risk.lastTradePrice !== undefined) {
    if (Math.abs(price - risk.lastTradePrice) > collar) return RejectReason.RiskPriceCollar;
  }

  if (limits.maxAbsPosition !== undefined) {
    const pos = risk.positions.get(participant) ?? 0;
    const open = book.openQty(participant, side, except) + extraOpen(participant, side); // walks the book, so only if there is a limit
    const worst = side === "Buy" ? pos + open + qty : pos - open - qty;
    if (Math.abs(worst) > limits.maxAbsPosition) return RejectReason.RiskPosition;
  }
  return undefined;
}

/**
 * Update positions and the last trade price from one event's outputs. `takerSide` is the side of
 * the aggressing order (the new order, or the amended order); maker participants come from the book.
 */
export function afterOutputs(risk: RiskState, outputs: readonly Output[], takerSide: Side | undefined, book: OrderBook): RiskState {
  let positions: Map<ParticipantId, number> | undefined;
  let last = risk.lastTradePrice;
  for (const o of outputs) {
    if (o.type !== "Fill") continue;
    // An auction fill has no aggressor; by convention takerId is the buy order (D43).
    const side = o.auction === true ? "Buy" : takerSide;
    if (side === undefined) throw new Error("a Fill without a taker side"); // impossible by construction
    const taker = book.ownerOf(o.takerId);
    const maker = book.ownerOf(o.makerId);
    if (taker === undefined || maker === undefined) throw new Error(`unknown owner for fill ${o.makerId}/${o.takerId}`);
    positions ??= new Map(risk.positions);
    const signed = side === "Buy" ? o.qty : -o.qty;
    bump(positions, taker, signed);
    bump(positions, maker, -signed);
    last = o.price;
  }
  return positions === undefined && last === risk.lastTradePrice ? risk : { config: risk.config, positions: positions ?? risk.positions, lastTradePrice: last };
}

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
