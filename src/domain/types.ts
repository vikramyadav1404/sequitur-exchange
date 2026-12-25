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

/** Who sent an order (D19): 1-32 chars of letters, digits, space, `_`, `.`, `-`; no space at either end. */
export type ParticipantId = Brand<string, "ParticipantId">;

const PARTICIPANT_RULE = /^[A-Za-z0-9_.-](?:[A-Za-z0-9 _.-]{0,30}[A-Za-z0-9_.-])?$/;

/**
 * Participant of orders read from v1 log records, which had no participant (D22). Orders of this
 * participant are never self-matched (D30): they predate participants, so two of them are not
 * known to belong to the same trader, and old logs must replay to the trades they always had.
 */
export const LEGACY_PARTICIPANT = "legacy" as ParticipantId;

/** D30: does self-match prevention apply between a taker and a maker of these participants? */
export const isSelfMatch = (taker: ParticipantId, maker: ParticipantId): boolean =>
  taker === maker && taker !== LEGACY_PARTICIPANT;

export function participantId(s: string): Result<ParticipantId> {
  return PARTICIPANT_RULE.test(s)
    ? ok(s as ParticipantId)
    : err(`invalid participant: ${JSON.stringify(s)} (1-32 chars: letters, digits, space, _ . -; no space at the ends)`);
}

/**
 * The sender's own number for a command (D59): 1-32 letters, digits, `_` or `-`. It is in the log next to the command,
 * so that a command that comes a second time can be recognised. The engine never reads it.
 */
export type Ref = Brand<string, "Ref">;

const REF_RULE = /^[A-Za-z0-9_-]{1,32}$/;

export function ref(x: unknown): Result<Ref> {
  return typeof x === "string" && REF_RULE.test(x) ? ok(x as Ref) : err(`invalid ref: ${JSON.stringify(x)} (1-32 letters, digits, _ or -)`);
}

// ---------- Side ----------

export type Side = "Buy" | "Sell";

// ---------- Self-match prevention (D30) ----------

/** What to do when a taker would trade with a resting order of the same participant. Absent = CancelResting. */
export type StpMode = "CancelResting" | "CancelAggressing" | "CancelBoth" | "DecrementAndCancel";
export const STP_MODES: readonly StpMode[] = ["CancelResting", "CancelAggressing", "CancelBoth", "DecrementAndCancel"];
export const DEFAULT_STP: StpMode = "CancelResting";

// ---------- Commands (input to the book) ----------

export type NewLimit = {
  readonly type: "NewLimit";
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly price: Price;
  readonly qty: Qty;
  /** Post-only (D28): if it would cross on arrival it is Rejected instead of trading. Absent = normal limit. */
  readonly postOnly?: true;
  readonly stp?: StpMode;
};

export type Cancel = {
  readonly type: "Cancel";
  readonly orderId: OrderId;
};

/** Takes whatever liquidity is there at any price. Never rests. */
export type NewMarket = {
  readonly type: "NewMarket";
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly qty: Qty;
  readonly stp?: StpMode;
};

/** Immediate-or-cancel: matches up to `price`, then the rest is cancelled. Never rests. */
export type NewIOC = {
  readonly type: "NewIOC";
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly price: Price;
  readonly qty: Qty;
  readonly stp?: StpMode;
};

/** Fill-or-kill (D27): fills its whole qty at prices up to `price`, or does nothing at all. Never rests. */
export type NewFOK = {
  readonly type: "NewFOK";
  readonly orderId: OrderId;
  readonly participant: ParticipantId;
  readonly side: Side;
  readonly price: Price;
  readonly qty: Qty;
  readonly stp?: StpMode;
};

/**
 * Change a resting limit order. A new price, a new quantity, or both.
 * `newTotalQty` is the WHOLE order: what it has filled already and what is left of it (D87). A fill that comes before the amend leaves
 * less, so the order never trades more than its sender has asked for. If it has filled that much already, the rest is cancelled.
 * `newQty` is what should be LEFT (D29). Only older logs have it. It means there what it always meant, but nobody can send it any more.
 * Price unchanged and not more left than before: it keeps its queue place. Anything else: it leaves its place and arrives again at the
 * tail of its (new) price level, trading first as a taker if the new price crosses. The order keeps its orderId.
 */
export type Amend = {
  readonly type: "Amend";
  readonly orderId: OrderId;
  readonly newPrice?: Price;
} & ({ readonly newTotalQty?: Qty; readonly newQty?: never } | { readonly newQty?: Qty; readonly newTotalQty?: never });

/** Commands the order book handles. */
export type Command = NewLimit | NewMarket | NewIOC | NewFOK | Cancel | Amend;

// ---------- Risk configuration (D32, D33) ----------

/** Limits that apply to one participant. Absent = no limit. */
export type RiskLimits = {
  readonly maxOrderQty?: number; // > 0: largest qty one new order (or amend) may have; for `newTotalQty` it is the whole order
  readonly maxAbsPosition?: number; // > 0: |position| may never exceed this, counting open orders as if they filled
};

/** The whole pre-trade risk config. `overrides` replace the default limits for one participant. */
export type RiskConfig = RiskLimits & {
  readonly collarTicks?: number; // > 0: a priced order must be within this many ticks of the last trade
  readonly overrides?: readonly ({ readonly participant: ParticipantId } & RiskLimits)[];
};

/** Replaces the risk config. Logged like any command, so replay applies it at the same point. */
export type ConfigSet = { readonly type: "ConfigSet"; readonly config: RiskConfig };

// ---------- Trading phases (D42) ----------

/**
 * Move the market to another trading phase. Logged like any command, so replay is exact.
 * - AuctionInput carries the auction's reference price and the stage-1 band in whole percent.
 * - AuctionRandomClose carries the seed of the random close and the window (in events) it falls in.
 */
export type PhaseChange =
  | { readonly type: "PhaseChange"; readonly to: "PreOpen" }
  | { readonly type: "PhaseChange"; readonly to: "Continuous" }
  | { readonly type: "PhaseChange"; readonly to: "AuctionInput"; readonly referencePrice: Price; readonly bandPercent: number }
  | { readonly type: "PhaseChange"; readonly to: "AuctionNoCancel" }
  | { readonly type: "PhaseChange"; readonly to: "AuctionRandomClose"; readonly seed: number; readonly window: number }
  | { readonly type: "PhaseChange"; readonly to: "Closed" };

export type PhaseName = PhaseChange["to"];
export const PHASE_NAMES: readonly PhaseName[] = ["PreOpen", "Continuous", "AuctionInput", "AuctionNoCancel", "AuctionRandomClose", "Closed"];

// ---------- Trading halt and mass cancellation (D88) ----------

/** From here on nothing trades, and no order is taken or changed, until `Resume`. The phase stays what it is; a halt lies on top of it. */
export type Halt = { readonly type: "Halt" };
/** Ends a halt. The market goes on in the phase in which it is then. */
export type Resume = { readonly type: "Resume" };

/** A participant cancels all of his open orders: the ones in the book, and at-auction orders that wait for the uncross. */
export type CancelAll = { readonly type: "CancelAll"; readonly participant: ParticipantId };

/**
 * The operator cancels all open orders of one participant, or of everybody. Which of the two has to be said: a field that somebody has
 * forgotten must not cancel the orders of the whole market.
 */
export type OperatorCancel = { readonly type: "OperatorCancel" } & (
  | { readonly participant: ParticipantId; readonly everybody?: never }
  | { readonly everybody: true; readonly participant?: never }
);

/**
 * The operator puts one participant out (D92): all of his open orders are cancelled, and from here on he gets no new one in, until `Enable`. Both
 * in one event, so nothing of his can come in between.
 */
export type Disable = { readonly type: "Disable"; readonly participant: ParticipantId };
/** He may trade again. His old orders do not come back. */
export type Enable = { readonly type: "Enable"; readonly participant: ParticipantId };

/** Everything the sequencer can put in the log: order commands and control commands. */
export type EngineCommand = Command | CancelAll | ConfigSet | PhaseChange | Halt | Resume | OperatorCancel | Disable | Enable;

/** Commands that create a new order (everything except Cancel). */
export type NewOrder = NewLimit | NewMarket | NewIOC | NewFOK;
export const isNewOrder = (c: EngineCommand): c is NewOrder => "side" in c; // no other command says buy or sell

// ---------- Outputs (what the book emits) ----------

/** `orderId` is the id of the command that was accepted (D20). */
export type Accepted = { readonly type: "Accepted"; readonly orderId: OrderId };

/** Shared reject strings, so both books return exactly the same output. */
export const RejectReason = {
  DuplicateOrderId: "duplicate orderId",
  UnknownOrderId: "unknown orderId",
  PostOnlyWouldCross: "post-only would cross",
  RiskMaxOrderQty: "risk: order qty above limit",
  RiskPriceCollar: "risk: price outside collar",
  RiskPosition: "risk: position limit",
  WrongPhase: "wrong phase",
  MarketHalted: "market halted",
  TraderDisabled: "trader disabled",
  OutsideAuctionLimit: "outside auction price limit",
} as const;
export type RejectReason = (typeof RejectReason)[keyof typeof RejectReason];

/** `orderId` is the id named by the rejected command (for a Cancel: the id it tried to cancel) (D20). */
export type Rejected = {
  readonly type: "Rejected";
  readonly orderId: OrderId;
  readonly reason: RejectReason;
};

export type Fill = {
  readonly type: "Fill";
  readonly makerId: OrderId;
  readonly takerId: OrderId;
  readonly price: Price;
  readonly qty: Qty;
  /** An auction fill (D43): there is no aggressor; makerId is the sell order, takerId the buy order. */
  readonly auction?: true;
};

export type Cancelled = {
  readonly type: "Cancelled";
  readonly orderId: OrderId;
  readonly remainingQty: Qty;
  /** Set when self-match prevention cancelled it (D30). */
  readonly selfMatch?: true;
  /** Set when an amend ended the order, because it had filled all that the amend asks for (D87). */
  readonly byAmend?: true;
};

/** A successful Amend: the order's side, new price and new remaining qty, before any matching (D29). */
export type Amended = {
  readonly type: "Amended";
  readonly orderId: OrderId;
  readonly side: Side;
  readonly price: Price;
  readonly qty: Qty;
  /** Only if the amend names the whole order (D87): what it has filled before. The whole order is `filled` and `qty` together. */
  readonly filled?: number;
};

/** DecrementAndCancel self-match prevention took `by` lots off an order that stays alive (D30). */
export type Reduced = {
  readonly type: "Reduced";
  readonly orderId: OrderId;
  readonly by: Qty;
  readonly remainingQty: Qty;
};

/** The market moved to another phase (D42). */
export type PhaseChanged = { readonly type: "PhaseChanged"; readonly phase: PhaseName };
/** A PhaseChange that is not allowed from the current phase; nothing changed. */
export type PhaseChangeRejected = {
  readonly type: "PhaseChangeRejected";
  readonly from: PhaseName;
  readonly to: PhaseName;
  /** Set when it is only refused because of a halt: the end of this auction would trade (D88). */
  readonly halted?: true;
};
/** The closing auction uncrossed at `price` with `volume` lots (price null and volume 0: nothing could trade) (D43). */
export type Uncrossed = { readonly type: "Uncrossed"; readonly price: Price | null; readonly volume: number };

/** The market is halted (D88). `since` is the event that has halted it: this one, or an earlier one if it was halted already. */
export type Halted = { readonly type: "Halted"; readonly since: SeqNo };
/** The market is not halted any more. `since` is the event that had halted it; null if it was not halted. */
export type Resumed = { readonly type: "Resumed"; readonly since: SeqNo | null };
/** The end of a mass cancel (D88). Before it there is one `Cancelled` for every order that was open: so many, or none. */
export type AllCancelled = { readonly type: "AllCancelled"; readonly orders: number };
/** A participant wanted to cancel all of his orders where the phase allows no cancels. Every one of them is still there. */
export type CancelAllRejected = { readonly type: "CancelAllRejected"; readonly reason: RejectReason };
/**
 * This participant is disabled (D92). `since` is the event that has disabled him: this one, or an earlier one if he was disabled already. Behind it
 * come his cancelled orders, as after a mass cancel.
 */
export type Disabled = { readonly type: "Disabled"; readonly since: SeqNo };
/** He is not disabled any more. `since` is the event that had disabled him; null if he was not disabled. */
export type Enabled = { readonly type: "Enabled"; readonly since: SeqNo | null };

export type Output =
  | Accepted
  | Rejected
  | Fill
  | Cancelled
  | Amended
  | Reduced
  | PhaseChanged
  | PhaseChangeRejected
  | Uncrossed
  | Halted
  | Resumed
  | AllCancelled
  | CancelAllRejected
  | Disabled
  | Enabled;

// ---------- Sequenced events (what the log stores and the engine consumes) ----------

/** A command after the sequencer has given it a place in the total order. */
export type SequencedEvent = {
  readonly seq: SeqNo; // 1, 2, 3, ... with no gaps
  readonly ts: number; // integer ms from the injected clock; informational only, never used for matching
  readonly ref?: Ref; // the sender's own number, if there is one; never used for matching (D59)
  readonly command: EngineCommand;
};

// ---------- Small pure helpers ----------

export const opposite = (side: Side): Side => (side === "Buy" ? "Sell" : "Buy");

/**
 * What is left of an order after an amend, if it has `left` lots now and `filled` before. Not above 0: it has filled all that the amend
 * asks for, so it ends (D87).
 */
export const leftAfter = (cmd: Amend, left: number, filled: number): number =>
  cmd.newTotalQty === undefined ? (cmd.newQty ?? left) : cmd.newTotalQty - filled;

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
