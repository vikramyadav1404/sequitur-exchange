// The web app's link to the engine. Everything here calls the same code the CLIs use:
// LiveExchange (sequencer -> log -> engine), the market-data feed and client, and the state hash.
// The Trade page shows a MarketView: the exchange in this tab (LiveSession, here) or the one of a server (remote.ts).
// Who placed an order is the engine's own `participant` (the signed-in trader's name), so the UI reads
// "your orders" straight from the engine's snapshot.

import { phaseName, type TradingPhase } from "../../../src/auction/phase.js";
import { indicative, type EngineState } from "../../../src/engine/engine.js";
import { LiveExchange } from "../../../src/exchange/liveExchange.js";
import { PositionProjection, type PositionReport } from "../../../src/projection/positions.js";
import { FileLogWriter, parseLog } from "../../../src/log/eventLog.js";
import { MemoryFileSystem } from "../../../src/storage/fs.js";
import { FeedPublisher, levelsOf, type FeedMessage, type Indicative, type L2Book, type Trade } from "../../../src/marketdata/feed.js";
import { MarketDataClient } from "../../../src/marketdata/client.js";
import { firstMismatch, replayEvents, stateHash, type Checkpoint, type ReplayResult } from "../../../src/replay/replay.js";
import { systemClock } from "../../../src/sequencer/sequencer.js";
import type { BookSnapshot } from "../../../src/domain/book.js";
import {
  err,
  isNewOrder,
  ok,
  orderId,
  participantId,
  price,
  qty,
  seqNo,
  type Amend,
  type Command,
  type EngineCommand,
  type OrderId,
  type Output,
  type ParticipantId,
  type PhaseName,
  type StpMode,
  type Result,
  type SequencedEvent,
  type Side,
} from "../../../src/domain/types.js";
import { describeStop, describeStopped, openCounts } from "./stop.js";
import sampleLogText from "../../../examples/sample.ndjson?raw";
import sampleCheckpointsText from "../../../examples/sample.checkpoints.ndjson?raw";

export const CHECKPOINT_EVERY = 25;

/** So many of the last events, and of the last trades, are kept for the page; at most twice as many. The log has all of them. */
const KEEP = 1000;
/** With more ids than this the state hash takes long enough to hold up the page after every event. */
const MANY_IDS = 20_000;

export type HistoryEntry = {
  readonly event: SequencedEvent;
  readonly outputs: readonly Output[];
  readonly feed: readonly FeedMessage[];
  readonly owner: string; // who sent it ("sample" for the seed log, "" if the log does not say it)
};

export type OpenOrder = {
  readonly orderId: OrderId;
  readonly side: Side;
  readonly price: number;
  readonly qty: number; // what is left
  readonly filled: number;
  readonly queuePosition: number; // 1 = next to fill at its price
};

// ---------- sample data shipped with the repo ----------

export function loadSampleEvents(): SequencedEvent[] {
  const r = parseLog(sampleLogText);
  if (!r.ok) throw new Error(`examples/sample.ndjson is invalid:\n${r.error.join("\n")}`);
  return r.value;
}

export function parseCheckpoints(text: string): Result<Checkpoint[], string[]> {
  const out: Checkpoint[] = [];
  const errors: string[] = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    try {
      const raw = JSON.parse(line) as { seq?: unknown; stateHash?: unknown };
      const s = typeof raw.seq === "number" ? seqNo(raw.seq) : err("seq must be a number");
      if (!s.ok) errors.push(`line ${i + 1}: ${s.error}`);
      else if (typeof raw.stateHash !== "string") errors.push(`line ${i + 1}: stateHash must be a string`);
      else out.push({ seq: s.value, stateHash: raw.stateHash });
    } catch {
      errors.push(`line ${i + 1}: not valid JSON`);
    }
  });
  return errors.length > 0 ? err(errors) : ok(out);
}

export function loadSampleCheckpoints(): Checkpoint[] {
  const r = parseCheckpoints(sampleCheckpointsText);
  if (!r.ok) throw new Error(`examples/sample.checkpoints.ndjson is invalid:\n${r.error.join("\n")}`);
  return r.value;
}

// ---------- live trading ----------

/** A command that was sent to a server and has no definite answer yet (D60). */
export type OnItsWay = {
  readonly command: EngineCommand;
  /** "not confirmed": it is too late to send it once more without being asked. */
  readonly state: "sending" | "asking again" | "not confirmed";
  readonly askAgain: () => void; // send the same command again, which can't make two of it
  readonly leaveIt: () => void; // stop asking; it may still turn up in the log
};

/** What the Trade page shows of a market, kept up to date event by event. */
export abstract class MarketView {
  /** True if this is one market for everybody on a server, false if it is only in this tab. */
  abstract readonly shared: boolean;
  /** Is this the operator? Only he can change the phase, halt the market and cancel the orders of somebody else. */
  abstract readonly isOperator: boolean;
  /**
   * The name of whoever is in the log as `participant`, if this page may know it: on a server there are pseudonyms in the log (D91), a trader
   * knows only his own name, and the operator knows all.
   */
  nameOf(_participant: string): string | undefined {
    return undefined;
  }
  /** A trader as the page shows him. */
  label(participant: string): string {
    const name = this.nameOf(participant);
    return name === undefined || name === participant ? participant : `${participant} (${name})`;
  }

  /** The last events. */
  readonly history: HistoryEntry[] = [];
  /** At most one command is on its way at a time. Without a server there never is one. */
  onItsWay: OnItsWay | undefined;

  private readonly publisher = new FeedPublisher();
  private readonly client = new MarketDataClient(KEEP);
  private hashed: { readonly seq: number; readonly hash: string } | undefined;
  private readonly positionsProjection = new PositionProjection(); // rebuilt from events + outputs only (D35)
  private levels: L2Book = { bids: [], asks: [] }; // the book after the last event
  private readonly listeners = new Set<() => void>();
  private changes = 0;

  abstract current(): EngineState;

  /** Send a command. The value is what the engine did. An error says why there is nothing to show. */
  abstract send(command: EngineCommand, trader: string): Promise<Result<HistoryEntry>>;

  // For useSyncExternalStore: the views below are new whenever version() is.
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly version = (): number => this.changes;
  protected changed(): void {
    this.changes++;
    for (const listener of this.listeners) listener();
  }

  /** Take in one event that the engine has just handled. */
  protected record(event: SequencedEvent, outputs: readonly Output[], owner: string): HistoryEntry {
    const before = this.levels;
    this.levels = levelsOf(this.current().book);
    // During the closing auction the feed also publishes the indicative uncross (D43).
    const feed = this.publisher.publish(event, outputs, before, this.levels, indicative(this.current()));
    if (this.knowsAll) this.positionsProjection.apply(event, outputs);
    for (const m of feed) {
      const r = this.client.apply(m);
      if (!r.ok) throw new Error(r.error); // the feed is built in-process, so a gap would be a bug
    }
    const entry: HistoryEntry = { event, outputs, feed, owner };
    this.history.push(entry);
    if (this.history.length >= 2 * KEEP) this.history.splice(0, KEEP);
    return entry;
  }

  /** This view does not begin with the first event but with the current state (D81). */
  protected beginHere(): void {
    this.knowsAll = false;
    this.levels = levelsOf(this.current().book);
    this.client.beginWith(this.levels);
  }

  /** What the engine did with event `seq`, if that is not long ago. */
  protected entryOf(seq: number): HistoryEntry | undefined {
    return this.history[seq - (this.history[0]?.event.seq ?? 0)];
  }

  /** The next id nobody has used. Ids are never reused (D8). */
  nextOrderId(): number {
    return this.current().book.largestId() + 1;
  }

  snapshot(): BookSnapshot {
    return this.current().book.snapshot();
  }

  /** What a public market-data client sees: rebuilt from feed messages only. */
  l2(): L2Book {
    return this.client.book();
  }

  trades(): readonly Trade[] {
    return this.client.trades;
  }

  lastSeq(): number {
    return this.current().lastSeq;
  }

  /**
   * The state hash and the event that it is after. In a market with very many orders it is an older one: the hash goes over the numbers of
   * all of them.
   */
  hashNow(): { readonly seq: number; readonly hash: string } {
    const state = this.current();
    if (this.hashed === undefined || (this.hashed.seq !== state.lastSeq && state.book.idCount() <= MANY_IDS)) this.hashed = { seq: state.lastSeq, hash: stateHash(state) };
    return this.hashed;
  }
  protected hashIs(seq: number, hash: string): void {
    this.hashed = { seq, hash };
  }

  /** The price of the last trade, also of one that this page has not seen. */
  lastPrice(): number | undefined {
    return this.current().risk.lastTradePrice;
  }

  /** The market phase (D42). */
  phase(): TradingPhase {
    return this.current().phase;
  }

  phaseName(): PhaseName {
    return phaseName(this.phase());
  }

  /** The event that has halted the market (D88); 0 if it is not halted. */
  haltedAt(): number {
    return this.current().haltedAt;
  }

  /** The event that has disabled this trader (D92); undefined if he is not disabled. */
  disabledSince(participant: string): number | undefined {
    return this.current().disabled.get(participant as ParticipantId);
  }
  /** Everybody whom this page knows: who has ever sent an order, who is disabled, and on a server whoever has a name that the operator sees. */
  everybody(): string[] {
    const { book, disabled } = this.current();
    return [...new Set<string>([...book.participants(), ...disabled.keys(), ...this.named()])].filter((who) => who !== "").sort();
  }
  protected named(): Iterable<string> {
    return [];
  }

  /** Everybody who has open orders, and how many. */
  openCounts(): [string, number][] {
    return openCounts(this.current());
  }

  /** The latest indicative auction message from the public feed, while the closing auction runs. */
  indicative(): Indicative | undefined {
    return this.phase().kind === "ClosingAuction" ? this.client.indicative : undefined;
  }

  /** Has this view seen every event? Without the first ones nobody can say what somebody has paid for his position. */
  knowsAll = true;

  /** Position, average entry and realised PnL per participant (FIFO lots, D35). */
  positions(): PositionReport[] {
    return this.positionsProjection.report();
  }

  /** Only the positions, as the engine has them. They are always known. */
  lots(): [string, number][] {
    return [...this.current().risk.positions].sort(([a], [b]) => (a < b ? -1 : 1));
  }

  /** Resting orders whose engine participant is `participant`. */
  openOrders(participant: string): OpenOrder[] {
    const snap = this.snapshot();
    const { book } = this.current();
    const out: OpenOrder[] = [];
    for (const [side, levels] of [["Buy", snap.bids], ["Sell", snap.asks]] as const) {
      for (const level of levels) {
        level.orders.forEach((o, i) => {
          if (o.participant === participant) {
            out.push({ orderId: o.orderId, side, price: level.price, qty: o.qty, filled: book.filledOf(o.orderId), queuePosition: i + 1 });
          }
        });
      }
    }
    return out;
  }
}

/** The exchange in this browser tab: the engine, the sequencer and the log all run here. */
export class LiveSession extends MarketView {
  readonly shared = false;
  readonly isOperator = true;
  // The browser has no disk: the log goes to the in-memory file system (D37), with no fsync.
  private readonly fs = (() => {
    const fs = new MemoryFileSystem();
    fs.create("session.ndjson");
    return fs;
  })();
  private readonly exchange = new LiveExchange(systemClock, new FileLogWriter("session.ndjson", this.fs, { kind: "none" }), CHECKPOINT_EVERY);

  /** Starts from the sample log, so the book has liquidity and the first checkpoints can be compared with the sample's. */
  constructor(seed: readonly SequencedEvent[]) {
    super();
    for (const e of seed) this.submit(e.command, "sample");
  }

  current(): EngineState {
    return this.exchange.current();
  }

  checkpoints(): readonly Checkpoint[] {
    return this.exchange.checkpoints();
  }

  send(command: EngineCommand, trader: string): Promise<Result<HistoryEntry>> {
    const entry = this.submit(command, trader);
    this.changed();
    return Promise.resolve(ok(entry));
  }

  private submit(command: EngineCommand, owner: string): HistoryEntry {
    const { event, outputs } = this.exchange.submit(command);
    return this.record(event, outputs, owner);
  }
}

// ---------- building commands from the order ticket ----------

export type OrderType = "Limit" | "Market" | "IOC" | "FOK";

export type Ticket = {
  readonly side: Side;
  readonly type: OrderType;
  readonly price: string;
  readonly qty: string;
  readonly postOnly?: boolean; // only for Limit
  readonly stp?: StpMode; // self-match prevention (D30); default CancelResting
};

/** Uses the domain constructors, so the browser accepts exactly what the engine accepts. */
export function buildCommand(t: Ticket, id: number, trader: string): Result<Command> {
  const oid = orderId(id);
  if (!oid.ok) return oid;
  const who = participantId(trader);
  if (!who.ok) return who;
  const participant = who.value;
  if (t.qty.trim() === "") return err("Enter a quantity");
  const q = qty(Number(t.qty));
  if (!q.ok) return q;
  // Only a non-default mode is written, so default orders look exactly as before in the log.
  const stp = t.stp === undefined || t.stp === "CancelResting" ? {} : { stp: t.stp };
  if (t.type === "Market") return ok({ type: "NewMarket", orderId: oid.value, participant, side: t.side, qty: q.value, ...stp });
  if (t.price.trim() === "") return err("Enter a price");
  const p = price(Number(t.price));
  if (!p.ok) return p;
  const base = { orderId: oid.value, participant, side: t.side, price: p.value, qty: q.value, ...stp };
  switch (t.type) {
    case "Limit":
      return ok(t.postOnly === true ? { type: "NewLimit", ...base, postOnly: true } : { type: "NewLimit", ...base });
    case "IOC":
      return ok({ type: "NewIOC", ...base });
    case "FOK":
      return ok({ type: "NewFOK", ...base });
  }
}

export function cancelCommand(id: OrderId): Command {
  return { type: "Cancel", orderId: id };
}


export type PhaseForm = { readonly referencePrice: string; readonly bandPercent: string; readonly seed: string; readonly window: string };

/** A phase change (D42). The auction start carries its reference price and band; the random close its seed and window. */
export function phaseCommand(to: PhaseName, f: PhaseForm): Result<EngineCommand> {
  const whole = (text: string, name: string, min: number): Result<number> => {
    const n = Number(text);
    return text.trim() !== "" && Number.isSafeInteger(n) && n >= min ? ok(n) : err(`${name} must be a whole number of at least ${min}`);
  };
  switch (to) {
    case "AuctionInput": {
      const ref = price(Number(f.referencePrice));
      if (!ref.ok) return ref;
      const band = whole(f.bandPercent, "Band %", 1); // same range the log reader accepts: 1..100
      if (!band.ok) return band;
      if (band.value > 100) return err("Band % must be at most 100");
      return ok({ type: "PhaseChange", to, referencePrice: ref.value, bandPercent: band.value });
    }
    case "AuctionRandomClose": {
      const seed = whole(f.seed, "Seed", 0);
      if (!seed.ok) return seed;
      if (seed.value > 0xffffffff) return err("Seed must fit in 32 bits");
      const window = whole(f.window, "Window", 1);
      if (!window.ok) return window;
      return ok({ type: "PhaseChange", to, seed: seed.value, window: window.value });
    }
    default:
      return ok({ type: "PhaseChange", to } as EngineCommand);
  }
}

// ---------- replay ----------

export function replayTo(events: readonly SequencedEvent[], until: number): ReplayResult {
  return replayEvents(events, { until, checkpointEvery: CHECKPOINT_EVERY });
}

export type VerifyRow = { readonly seq: number; readonly expected: string; readonly actual: string | undefined };

export function verify(
  events: readonly SequencedEvent[],
  expected: readonly Checkpoint[],
): { rows: VerifyRow[]; mismatch: string | undefined } {
  const actual = replayEvents(events, { checkpointEvery: CHECKPOINT_EVERY }).checkpoints;
  const bySeq = new Map(actual.map((c) => [c.seq as number, c.stateHash]));
  const rows = expected.map((e) => ({ seq: e.seq as number, expected: e.stateHash, actual: bySeq.get(e.seq) }));
  return { rows, mismatch: firstMismatch(expected, actual) };
}

/** A copy of the log with one event's quantity changed by one lot, to show that verify catches it. */
export function tamper(events: readonly SequencedEvent[], seq: number): SequencedEvent[] {
  return events.map((e) => {
    if (e.seq !== seq || !("qty" in e.command)) return e;
    const q = qty(e.command.qty + 1);
    return q.ok ? { ...e, command: { ...e.command, qty: q.value } } : e;
  });
}

// ---------- text for the UI ----------

/** The same without the order id: the server gives a new order its id, so before the answer it is not known. */
export const describeUnsent = (c: EngineCommand): string => (isNewOrder(c) ? describeCommand(c).replace(` · #${c.orderId}`, "") : describeCommand(c));

export function describeCommand(c: EngineCommand): string {
  switch (c.type) {
    case "NewLimit":
      return `${c.postOnly === true ? "Post-only" : "Limit"} ${c.side} ${c.qty} @ ${c.price} · #${c.orderId}${stpText(c.stp)}`;
    case "NewFOK":
      return `FOK ${c.side} ${c.qty} @ ${c.price} · #${c.orderId}${stpText(c.stp)}`;
    case "NewIOC":
      return `IOC ${c.side} ${c.qty} @ ${c.price} · #${c.orderId}${stpText(c.stp)}`;
    case "NewMarket":
      return `Market ${c.side} ${c.qty} · #${c.orderId}${stpText(c.stp)}`;
    case "Cancel":
      return `Cancel #${c.orderId}`;
    case "Amend":
      return `Amend #${c.orderId}${c.newPrice === undefined ? "" : ` price ${c.newPrice}`}${amount(c)}`;
    case "ConfigSet":
      return `Risk config ${JSON.stringify(c.config)}`;
    case "PhaseChange":
      return `Phase → ${c.to}${c.to === "AuctionInput" ? ` (ref ${c.referencePrice}, band ±${c.bandPercent}%)` : c.to === "AuctionRandomClose" ? ` (seed ${c.seed}, window ${c.window})` : ""}`;
    case "Halt":
    case "Resume":
    case "CancelAll":
    case "OperatorCancel":
    case "Disable":
    case "Enable":
      return describeStop(c);
  }
}

/** Older logs say what should be left (D29), newer ones the whole order (D87). */
const amount = (c: Amend): string => (c.newTotalQty !== undefined ? ` to ${c.newTotalQty} in all` : c.newQty !== undefined ? ` to ${c.newQty} left` : "");

const stpText = (m: StpMode | undefined): string => (m === undefined || m === "CancelResting" ? "" : ` · STP ${m}`);

export const STP_LABELS: Record<StpMode, string> = {
  CancelResting: "Cancel my resting order (default)",
  CancelAggressing: "Cancel this new order",
  CancelBoth: "Cancel both",
  DecrementAndCancel: "Shrink both by the overlap",
};

export const PHASE_LABELS: Record<PhaseName, string> = {
  PreOpen: "Pre-open",
  Continuous: "Continuous trading",
  AuctionInput: "Closing auction · order input",
  AuctionNoCancel: "Closing auction · no cancel",
  AuctionRandomClose: "Closing auction · random close",
  Closed: "Closed",
};

/** Short names for the stats bar. */
export const PHASE_SHORT: Record<PhaseName, string> = {
  PreOpen: "Pre-open",
  Continuous: "Continuous",
  AuctionInput: "Auction",
  AuctionNoCancel: "No cancel",
  AuctionRandomClose: "Random close",
  Closed: "Closed",
};

export function describeOutput(o: Output): string {
  switch (o.type) {
    case "Accepted":
      return `Accepted #${o.orderId}`;
    case "Rejected":
      return `Rejected #${o.orderId}: ${o.reason}`;
    case "Fill":
      return `Filled ${o.qty} @ ${o.price} against #${o.makerId}`;
    case "Cancelled":
      return `Cancelled #${o.orderId}, ${o.remainingQty} not filled${o.selfMatch === true ? " (self-match prevention)" : o.byAmend === true ? " (it has filled all that the amend asks for)" : ""}`;
    case "Amended":
      return `Amended #${o.orderId} to ${o.qty} @ ${o.price}${o.filled === undefined ? "" : ` (${o.filled + o.qty} in all, ${o.filled} filled)`}`;
    case "Reduced":
      return `Reduced #${o.orderId} by ${o.by} (self-match prevention), ${o.remainingQty} left`;
    case "PhaseChanged":
      return `Market phase is now ${o.phase}`;
    case "PhaseChangeRejected":
      return `Phase change ${o.from} → ${o.to} is not allowed${o.halted === true ? " in a halted market, because the auction would trade" : ""}`;
    case "Uncrossed":
      return o.price === null ? "Auction uncross: nothing could trade" : `Auction uncrossed at ${o.price}, ${o.volume} lots`;
    case "Halted":
    case "Resumed":
    case "AllCancelled":
    case "CancelAllRejected":
    case "Disabled":
    case "Enabled":
      return describeStopped(o);
  }
}
