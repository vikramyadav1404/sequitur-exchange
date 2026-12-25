// PURE ENGINE: step(state, event) -> { state, outputs }.
// No clock, no randomness, no I/O. The same state + event always gives the same result.
// The trading phase (D42) decides which commands are accepted; the closing auction (D43) collects
// orders without matching and uncrosses them at one price.

import { bandFor, closeAtFor, initialPhase, phaseName, transitionAllowed, type AtAuctionOrder, type TradingPhase } from "../auction/phase.js";
import { uncross, type AuctionOrder, type UncrossResult } from "../auction/uncross.js";
import type { LevelStructure } from "../book/levelIndex.js";
import { OrderBook } from "../book/orderBook.js";
import { afterOutputs, checkOrder, copyOf, endsOrder, hasNoLimit, initialRisk, wasRefusedBefore, type RiskState, type Waiting } from "../risk/riskGate.js";
import {
  assertNever,
  isNewOrder,
  RejectReason,
  seqNo,
  type Amend,
  type Cancel,
  type NewOrder,
  type OrderId,
  type Output,
  type ParticipantId,
  type PhaseChange,
  type Price,
  type Qty,
  type SeqNo,
  type SequencedEvent,
  type Side,
} from "../domain/types.js";

export type EngineState = {
  readonly book: OrderBook;
  readonly lastSeq: SeqNo; // 0 = nothing processed yet
  readonly risk: RiskState; // pre-trade risk config, positions and last trade price (D32); positions change in place like the book (D79)
  readonly phase: TradingPhase; // D42; never mutated (replaced)
  /**
   * Has an order been amended by its whole quantity (D87)? Then what the orders have filled decides about later events, so from there on
   * it is in the state hash. Before, it decides about nothing, and all logs that are older than this rule keep their hashes.
   */
  readonly filledCounts?: boolean;
  readonly haltedAt: SeqNo; // the event that has halted the market (D88); 0 = it is not halted
  readonly disabled: ReadonlyMap<ParticipantId, SeqNo>; // who gets no order in, and since which event (D92); never mutated (replaced)
};

export type StepResult = { readonly state: EngineState; readonly outputs: Output[] };

export const NOT_HALTED = 0 as SeqNo;
export const NOBODY_DISABLED: ReadonlyMap<ParticipantId, SeqNo> = new Map();

/** Thrown when an event arrives out of order. This is a system fault (lost or duplicated event), not bad user input. */
export class SequenceError extends Error {
  constructor(
    readonly expected: number,
    readonly got: number,
  ) {
    super(`sequence error: expected seq ${expected}, got ${got}`);
    this.name = "SequenceError";
  }
}

/** `levels` picks the book's price-level structure (D45); results are identical for every choice. */
export function initialState(levels: LevelStructure = { kind: "sorted" }): EngineState {
  return { book: new OrderBook(levels), lastSeq: 0 as SeqNo, risk: initialRisk(), phase: initialPhase(), filledCounts: false, haltedAt: NOT_HALTED, disabled: NOBODY_DISABLED };
}

/**
 * Pure step: never changes `state`. Copies the book and the positions first, so it costs O(book size) per call.
 * Use it when you need the old state afterwards (tests, what-if checks).
 */
export function step(state: EngineState, event: SequencedEvent): StepResult {
  return stepInPlace({ ...state, book: state.book.clone(), risk: copyOf(state.risk) }, event);
}

/**
 * Same result as `step`, but takes ownership of `state` and updates its book and its positions in place
 * (no copy). The caller must not use the old `state` afterwards. Replay uses this.
 */
export function stepInPlace(state: EngineState, event: SequencedEvent): StepResult {
  const expected = state.lastSeq + 1;
  if (event.seq !== expected) throw new SequenceError(expected, event.seq);
  const next = seqNo(event.seq);
  if (!next.ok) throw new Error(next.error); // unreachable: event.seq is a valid SeqNo
  const m: Mutable = { book: state.book, risk: state.risk, phase: state.phase, haltedAt: state.haltedAt, disabled: state.disabled, outputs: [] };
  const cmd = event.command;

  // D42: the random close happens before the first event whose seq reaches closeAt. In a halted market nothing trades, so there it waits
  // for the first event after the halt; and a halt that comes just then comes before it (D88).
  const isDue = m.phase.kind === "ClosingAuction" && m.phase.stage.kind === "RandomClose" && event.seq >= m.phase.stage.closeAt;
  if (isDue && !isHalted(m) && cmd.type !== "Halt") {
    runUncross(m);
    m.phase = { kind: "Closed" };
    m.outputs.push({ type: "PhaseChanged", phase: "Closed" });
  }

  switch (cmd.type) {
    case "ConfigSet":
      // D33: a config change produces no outputs; it only changes what later orders are checked against.
      m.risk = { ...m.risk, config: cmd.config };
      break;
    case "PhaseChange":
      changePhase(m, cmd, event.seq);
      break;
    case "Halt":
      if (!isHalted(m)) m.haltedAt = next.value;
      m.outputs.push({ type: "Halted", since: m.haltedAt });
      break;
    case "Resume":
      m.outputs.push({ type: "Resumed", since: isHalted(m) ? m.haltedAt : null });
      m.haltedAt = NOT_HALTED;
      break;
    case "CancelAll":
      // It is what the participant could do order by order, so it needs a phase in which he could.
      if (allowsCancels(m.phase)) cancelAllOf(m, cmd.participant);
      else m.outputs.push({ type: "CancelAllRejected", reason: RejectReason.WrongPhase });
      break;
    case "OperatorCancel":
      if (cmd.everybody === true) cancelAll(m, m.book.cancelEverybodys(), () => true);
      else cancelAllOf(m, cmd.participant);
      break;
    case "Disable": {
      const since = m.disabled.get(cmd.participant) ?? next.value;
      m.disabled = new Map(m.disabled).set(cmd.participant, since);
      m.outputs.push({ type: "Disabled", since });
      cancelAllOf(m, cmd.participant); // in every phase, like the one of the operator
      break;
    }
    case "Enable": {
      m.outputs.push({ type: "Enabled", since: m.disabled.get(cmd.participant) ?? null });
      m.disabled = new Map([...m.disabled].filter(([who]) => who !== cmd.participant));
      break;
    }
    case "Cancel":
    case "Amend":
    case "NewLimit":
    case "NewMarket":
    case "NewIOC":
    case "NewFOK":
      orderCommand(m, cmd);
      break;
    default:
      return assertNever(cmd);
  }
  // A command that is refused changes nothing, so it does not change this either.
  const filledCounts = state.filledCounts === true || (namesWhole(cmd) && m.outputs.at(-1)?.type !== "Rejected");
  return { state: { book: m.book, lastSeq: next.value, risk: m.risk, phase: m.phase, filledCounts, haltedAt: m.haltedAt, disabled: m.disabled }, outputs: m.outputs };
}

/** Is this an amend that names the whole order? Only this version and later ones know it. */
const namesWhole = (cmd: SequencedEvent["command"]): boolean => cmd.type === "Amend" && cmd.newTotalQty !== undefined;

type Mutable = { book: OrderBook; risk: RiskState; phase: TradingPhase; haltedAt: SeqNo; disabled: EngineState["disabled"]; outputs: Output[] };

export const isHalted = (s: { readonly haltedAt: SeqNo }): boolean => s.haltedAt !== NOT_HALTED;
/** In the last part of an auction nobody can take back an order any more (D42). */
export const allowsCancels = (phase: TradingPhase): boolean => phase.kind !== "ClosingAuction" || phase.stage.kind === "Input";

/**
 * Add outputs one by one (D65). As `push(...outputs)` they would be the arguments of one call, and those lie on the stack: one
 * event can have more outputs than fit there.
 */
function emit(m: Mutable, outputs: readonly Output[]): void {
  for (const o of outputs) m.outputs.push(o);
}

const reject = (m: Mutable, orderId: OrderId, reason: RejectReason): void => {
  m.outputs.push({ type: "Rejected", orderId, reason });
};

/** D88: cancel every open order of one participant, all of them in this one event. */
const cancelAllOf = (m: Mutable, who: ParticipantId): void => cancelAll(m, m.book.cancelAllOf(who), (other) => other === who);

/**
 * First the orders that the book has just cancelled, then the at-auction orders that wait, and at the end how many it were. Each of them ends
 * as if somebody had cancelled it alone.
 */
function cancelAll(m: Mutable, inBook: readonly Output[], isWanted: (who: ParticipantId) => boolean): void {
  const before = m.outputs.length;
  emit(m, inBook);
  if (m.phase.kind === "ClosingAuction") {
    const { atAuction } = m.phase;
    for (const o of atAuction) if (isWanted(o.participant)) m.outputs.push({ type: "Cancelled", orderId: o.orderId, remainingQty: o.qty as Qty });
    m.phase = { ...m.phase, atAuction: atAuction.filter((o) => !isWanted(o.participant)) };
  }
  m.outputs.push({ type: "AllCancelled", orders: m.outputs.length - before });
}

function orderCommand(m: Mutable, cmd: NewOrder | Cancel | Amend): void {
  const phase = m.phase;
  // D88: a halt only takes something away. What the phase refuses anyway stays refused, also a cancel in the last part of an auction.
  if (isHalted(m) && cmd.type !== "Cancel") return reject(m, cmd.orderId, RejectReason.MarketHalted);
  // D92: he has no order any more that he could change, so only new ones have to be refused.
  if (isNewOrder(cmd) && m.disabled.has(cmd.participant)) return reject(m, cmd.orderId, RejectReason.TraderDisabled);
  switch (phase.kind) {
    case "Continuous": {
      if (cmd.type === "Cancel") {
        emit(m, m.book.apply(cmd)); // cancels are never blocked by risk
        return;
      }
      // D32: the gate runs in front of the book; a rejected order never reaches it (and burns no id).
      const reason = checkOrder(m.risk, cmd, m.book);
      if (reason !== undefined) return reject(m, cmd.orderId, reason);
      const outputs = m.book.apply(cmd);
      m.risk = afterOutputs(m.risk, outputs, takerSide(cmd, outputs), m.book);
      emit(m, outputs);
      return;
    }
    case "PreOpen":
    case "Closed":
      if (cmd.type === "Cancel") emit(m, m.book.apply(cmd));
      else reject(m, cmd.orderId, RejectReason.WrongPhase);
      return;
    case "ClosingAuction":
      auctionCommand(m, phase, cmd);
      return;
    default:
      return assertNever(phase);
  }
}

/** The at-auction orders count for the position limit, too (D43). */
const waitingIn = (phase: TradingPhase): Waiting => (who, side) =>
  phase.kind === "ClosingAuction" ? phase.atAuction.filter((o) => o.participant === who && o.side === side).map((o) => o.qty) : [];

/**
 * The same as `stepInPlace`, and it also says if older versions gave this order another answer: before D70 they refused some that are
 * accepted now, and before D74 they accepted some that are refused now. From such an event on they have another state than this
 * version, for the same log.
 */
export function stepAndCompare(state: EngineState, event: SequencedEvent): StepResult & { readonly decidedAnew: boolean } {
  const { command } = event;
  if (!("orderId" in command) || command.type === "Cancel" || namesWhole(command)) return { ...stepInPlace(state, event), decidedAnew: false };
  const acceptedNow = wasRefusedBefore(state.risk, command, state.book, waitingIn(state.phase));
  const unlimited = hasNoLimit(state.risk, command, state.book);
  const r = stepInPlace(state, event);
  // It can still be refused for another reason, for example in a phase that takes no orders. Then nothing is different.
  const answer = r.outputs.find((o) => (o.type === "Accepted" || o.type === "Amended" || o.type === "Rejected") && o.orderId === command.orderId);
  const decidedAnew = answer?.type === "Rejected" ? unlimited && answer.reason === RejectReason.RiskPosition : acceptedNow && answer !== undefined;
  return { ...r, decidedAnew };
}

/** D42/D43: what the closing auction accepts. Nothing matches here; the uncross does that. */
function auctionCommand(m: Mutable, phase: Extract<TradingPhase, { kind: "ClosingAuction" }>, cmd: NewOrder | Cancel | Amend): void {
  const input = phase.stage.kind === "Input";
  const [lo, hi] = phase.stage.kind === "Input" ? phase.band : [phase.stage.lo, phase.stage.hi];
  const waiting = waitingIn(phase);
  switch (cmd.type) {
    case "NewIOC":
    case "NewFOK":
      return reject(m, cmd.orderId, RejectReason.WrongPhase);
    case "Cancel": {
      if (!allowsCancels(phase)) return reject(m, cmd.orderId, RejectReason.WrongPhase);
      const at = phase.atAuction.find((o) => o.orderId === cmd.orderId);
      if (at === undefined) {
        emit(m, m.book.apply(cmd)); // a cancel never matches
        return;
      }
      m.phase = { ...phase, atAuction: phase.atAuction.filter((o) => o !== at) };
      m.outputs.push({ type: "Cancelled", orderId: at.orderId, remainingQty: at.qty as Qty });
      return;
    }
    case "Amend": {
      if (!input) return reject(m, cmd.orderId, RejectReason.WrongPhase);
      if (cmd.newPrice !== undefined && (cmd.newPrice < lo || cmd.newPrice > hi) && !endsOrder(cmd, m.book)) return reject(m, cmd.orderId, RejectReason.OutsideAuctionLimit);
      const reason = checkOrder(m.risk, cmd, m.book, waiting);
      if (reason !== undefined) return reject(m, cmd.orderId, reason);
      emit(m, m.book.auctionAmend(cmd)); // at-auction orders are not in the book: "unknown orderId"
      return;
    }
    case "NewLimit": {
      if (cmd.postOnly === true) return reject(m, cmd.orderId, RejectReason.WrongPhase);
      if (cmd.price < lo || cmd.price > hi) return reject(m, cmd.orderId, RejectReason.OutsideAuctionLimit);
      const reason = checkOrder(m.risk, cmd, m.book, waiting);
      if (reason !== undefined) return reject(m, cmd.orderId, reason);
      emit(m, m.book.auctionRest(cmd));
      return;
    }
    case "NewMarket": {
      const reason = checkOrder(m.risk, cmd, m.book, waiting);
      if (reason !== undefined) return reject(m, cmd.orderId, reason);
      if (!m.book.reserveId(cmd.orderId, cmd.participant)) return reject(m, cmd.orderId, RejectReason.DuplicateOrderId);
      const order: AtAuctionOrder = { orderId: cmd.orderId, participant: cmd.participant, side: cmd.side, qty: cmd.qty };
      m.phase = { ...phase, atAuction: [...phase.atAuction, order] };
      m.outputs.push({ type: "Accepted", orderId: cmd.orderId });
      return;
    }
    default:
      return assertNever(cmd);
  }
}

function changePhase(m: Mutable, cmd: PhaseChange, seq: number): void {
  const from = phaseName(m.phase);
  if (!transitionAllowed(from, cmd.to)) {
    m.outputs.push({ type: "PhaseChangeRejected", from, to: cmd.to });
    return;
  }
  const phase = m.phase;
  if (isHalted(m) && cmd.to === "Closed" && phase.kind === "ClosingAuction" && uncrossNow(m.book, phase).volume > 0) {
    m.outputs.push({ type: "PhaseChangeRejected", from, to: cmd.to, halted: true }); // D88: nothing trades in a halted market
    return;
  }
  switch (cmd.to) {
    case "PreOpen":
    case "Continuous":
      m.phase = { kind: cmd.to };
      break;
    case "AuctionInput":
      m.phase = { kind: "ClosingAuction", stage: { kind: "Input" }, referencePrice: cmd.referencePrice, band: bandFor(cmd.referencePrice, cmd.bandPercent), atAuction: [] };
      break;
    case "AuctionNoCancel": {
      if (phase.kind !== "ClosingAuction") throw new Error("unreachable: transition table"); // checked above
      // New limits must lie between the lowest ask and the highest bid at the end of Input (D42).
      const snap = m.book.snapshot();
      const lowAsk = snap.asks[0]?.price;
      const highBid = snap.bids[0]?.price;
      const [lo, hi] = lowAsk === undefined || highBid === undefined ? phase.band : [Math.min(lowAsk, highBid) as Price, Math.max(lowAsk, highBid) as Price];
      m.phase = { ...phase, stage: { kind: "NoCancel", lo, hi } };
      break;
    }
    case "AuctionRandomClose": {
      if (phase.kind !== "ClosingAuction" || phase.stage.kind !== "NoCancel") throw new Error("unreachable: transition table");
      m.phase = { ...phase, stage: { kind: "RandomClose", lo: phase.stage.lo, hi: phase.stage.hi, closeAt: closeAtFor(seq, cmd.seed, cmd.window) } };
      break;
    }
    case "Closed":
      if (phase.kind === "ClosingAuction") runUncross(m); // an early close uncrosses now
      m.phase = { kind: "Closed" };
      break;
    default:
      return assertNever(cmd);
  }
  m.outputs.push({ type: "PhaseChanged", phase: cmd.to });
}

/** The orders taking part in the auction, each side in priority order: at-auction first, then the book (best price, FIFO). */
function auctionQueues(book: OrderBook, atAuction: readonly AtAuctionOrder[]): { buys: AuctionOrder[]; sells: AuctionOrder[] } {
  const snap = book.snapshot();
  const fromBook = (levels: typeof snap.bids) => levels.flatMap((l) => l.orders.map((o) => ({ orderId: o.orderId, price: l.price, qty: o.qty as number })));
  const market = (side: Side) => atAuction.filter((o) => o.side === side).map((o) => ({ orderId: o.orderId, price: undefined, qty: o.qty }));
  return { buys: [...market("Buy"), ...fromBook(snap.bids)], sells: [...market("Sell"), ...fromBook(snap.asks)] };
}

/** What the auction would do right now. */
function uncrossNow(book: OrderBook, phase: Extract<TradingPhase, { kind: "ClosingAuction" }>): UncrossResult {
  const { buys, sells } = auctionQueues(book, phase.atAuction);
  return uncross(buys, sells, phase.referencePrice);
}

/** The same for the indicative price on the feed; undefined outside the auction. */
export function indicative(state: EngineState): UncrossResult | undefined {
  return state.phase.kind === "ClosingAuction" ? uncrossNow(state.book, state.phase) : undefined;
}

/** D43: uncross at one price, fill, cancel what is left of the at-auction orders. */
function runUncross(m: Mutable): void {
  const phase = m.phase;
  if (phase.kind !== "ClosingAuction") return;
  const r = uncrossNow(m.book, phase);
  const outputs: Output[] = [{ type: "Uncrossed", price: r.price, volume: r.volume }];
  const atAuctionLeft = new Map(phase.atAuction.map((o) => [o.orderId, o.qty]));
  for (const f of r.fills) {
    outputs.push({ type: "Fill", makerId: f.sellId, takerId: f.buyId, price: r.price as Price, qty: f.qty, auction: true });
    for (const id of [f.sellId, f.buyId]) {
      const left = atAuctionLeft.get(id);
      if (left === undefined) m.book.auctionFill(id, f.qty);
      else atAuctionLeft.set(id, left - f.qty);
    }
  }
  for (const o of phase.atAuction) {
    const left = atAuctionLeft.get(o.orderId) as number;
    if (left > 0) outputs.push({ type: "Cancelled", orderId: o.orderId, remainingQty: left as Qty });
  }
  m.risk = afterOutputs(m.risk, outputs, undefined, m.book);
  m.phase = { ...phase, atAuction: [] };
  emit(m, outputs);
}

/** Side of the aggressing order: the new order's side, or the amended order's side (from Amended). */
function takerSide(cmd: NewOrder | Amend, outputs: readonly Output[]): Side | undefined {
  if (cmd.type === "Amend") return outputs.find((o) => o.type === "Amended")?.side;
  return cmd.side;
}
