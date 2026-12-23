// THE SHARED MARKET (D58): one durable exchange for everybody who is connected. Nothing here knows HTTP;
// src/server/http.ts turns requests into calls of this class.
//
// A client gets the log itself and replays it through the same engine (src/server/replica.ts), so every browser holds a
// copy of the server's market. The engine trusts its input, so this class checks what the engine does not:
//   - who it is: a name belongs to whoever took it first (src/server/names.ts);
//   - whose order it is: only its owner can cancel or amend it (the engine lets anybody, D19);
//   - the id: the server numbers new orders;
//   - how often: a command that comes again with the same ref is not a new one (D59);
//   - how much: a limit on commands per trader and second.
// Everything else (prices, quantities, risk limits, phases) is the engine's answer, and it is in the log.

import { phaseName } from "../auction/phase.js";
import { DurableExchange } from "../exchange/durableExchange.js";
import { encodeEvent, LEGACY_PARTICIPANT, parseCommand, parseEventLine, type Durability } from "../log/eventLog.js";
import { stateHash, type Checkpoint } from "../replay/replay.js";
import type { Clock } from "../sequencer/sequencer.js";
import { participantId, ref, type EngineCommand, type OrderId, type ParticipantId, type PhaseName } from "../domain/types.js";
import type { FileSystem } from "../storage/fs.js";
import { loadKey, Names } from "./names.js";
import { crcOf, type Cursor, type JoinReply, type LogReply, type Why } from "./protocol.js";

export type Answer<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly why: Why; readonly error: string };
const refuse = (why: Why, error: string): Answer<never> => ({ ok: false, why, error });

/** The state hash is computed after every CHECK_EVERY-th event, so that clients can compare their copy. */
export const CHECK_EVERY = 25;
/** Most events in one reply. A client that is far behind asks again. */
export const MAX_LINES = 2000;
const MAX_NAMES = 1000;
/** A trader may send BURST commands at once, and gets PER_SECOND new ones every second. */
export const BURST = 20;
export const PER_SECOND = 5;
/** A client asks again at least every 25 seconds (src/server/http.ts), so after this time it is gone. */
const GONE_AFTER_MS = 40_000;

/** The market's own traders (src/server/house.ts). Nobody else can take their names. */
export const HOUSE = { maker: "House maker" as ParticipantId, taker: "House taker" as ParticipantId };

/** The first event of a new market: risk limits, so that one trader can't spoil it for the others (D32). */
const LIMITS = {
  type: "ConfigSet",
  config: {
    collarTicks: 20,
    maxOrderQty: 100,
    maxAbsPosition: 1000,
    overrides: [HOUSE.maker, HOUSE.taker].map((participant) => ({ participant, maxAbsPosition: 1_000_000_000 })),
  },
};

export type MarketOptions = {
  readonly fs: FileSystem;
  readonly dir: string;
  readonly clock: Clock;
  readonly makeKey: () => string; // a random text, for a new market
  readonly durability?: Durability; // default: every event is on the disk before it is answered
  readonly snapshotEvery?: number;
};

const NEW_ORDERS: readonly unknown[] = ["NewLimit", "NewMarket", "NewIOC", "NewFOK"];
const CONTROL: readonly unknown[] = ["PhaseChange", "ConfigSet"];
/** All operators together count as one more sender. No trader can have this name. */
const OPERATOR = "";
const refKey = (sender: string, ref: string): string => `${sender}/${ref}`; // no name has a "/"
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export class Market {
  /** The log as text: line k-1 is event k. */
  private readonly lines: string[];
  /** The state hashes that were computed so far, by seq. */
  private readonly checks = new Map<number, Checkpoint>();
  private readonly sleeping = new Set<() => void>();
  private readonly seen = new Map<ParticipantId, number>();
  private readonly budget = new Map<ParticipantId, { left: number; at: number }>();
  /** In lower case: "vikram" and "Vikram" would look like the same trader. */
  private readonly taken = new Set<string>();
  /** The seq of every command that came with a ref, by sender and ref. */
  private readonly refs = new Map<string, number>();
  private nextId = 1;
  private closed = false;

  /** Recover the market in `dir`, or start a new one there. */
  static open(o: MarketOptions): Market {
    const { durability = { kind: "per-event" }, snapshotEvery = 1000 } = o;
    const exchange = DurableExchange.open(o.fs, o.dir, o.clock, { durability, snapshotEvery });
    const market = new Market(exchange, new Names(loadKey(o.fs, o.dir, o.makeKey)), o.clock);
    if (market.last() === 0) market.submit(HOUSE.maker, LIMITS, true);
    return market;
  }

  private constructor(
    private readonly exchange: DurableExchange,
    private readonly names: Names,
    private readonly clock: Clock,
  ) {
    const { events, state } = exchange.recovered;
    this.lines = events.map(encodeEvent);
    for (const { command } of events) if ("orderId" in command) this.nextId = Math.max(this.nextId, command.orderId + 1);
    for (const e of events) if (e.ref !== undefined) this.refs.set(refKey(this.senderOf(e.command), e.ref), e.seq);
    for (const [, owner] of state.book.ownerList()) this.taken.add(owner.toLowerCase());
    for (const name of [LEGACY_PARTICIPANT, HOUSE.maker, HOUSE.taker]) this.taken.add(name.toLowerCase());
  }

  // ---------- traders ----------

  /** Take a name, or come back to one with its token. */
  join(name: unknown, token: unknown): Answer<JoinReply> {
    const p = participantId(typeof name === "string" ? name : "");
    if (!p.ok) return refuse("bad request", p.error);
    const isBack = typeof token === "string" && this.names.owner(token) === p.value;
    if (!isBack) {
      if (this.taken.has(p.value.toLowerCase())) return refuse("taken", `somebody else has the name ${p.value} on this server`);
      if (this.taken.size >= MAX_NAMES) return refuse("full", "this server has no room for more names");
      this.taken.add(p.value.toLowerCase());
    }
    return { ok: true, value: { participant: p.value, token: this.names.token(p.value) } };
  }

  /** Whose token this is. */
  who(token: string | undefined): ParticipantId | undefined {
    return token === undefined ? undefined : this.names.owner(token);
  }

  /** Note that a trader is still there. If he has just come, the ones who wait get an answer, with the new number. */
  see(who: ParticipantId): void {
    const isNew = !this.seen.has(who);
    this.seen.set(who, this.clock.now());
    if (isNew) this.wakeAll();
  }

  /** How many traders are connected. */
  online(): number {
    const now = this.clock.now();
    for (const [who, at] of this.seen) if (now - at > GONE_AFTER_MS) this.seen.delete(who);
    return this.seen.size;
  }

  // ---------- commands ----------

  /**
   * A command as a client sends it: the fields of the log, but a new order has no orderId and no participant. Returns its
   * seq. It may have a ref, a number of the sender's own. If the same command comes again with it, nothing happens, and the
   * answer is the seq of the first one, whatever has changed since then (D59).
   */
  submit(who: ParticipantId, sent: unknown, operator = false): Answer<number> {
    if (this.closed) return refuse("stopped", "the server is closing");
    if (!isObject(sent)) return refuse("bad request", "a command is a JSON object");
    const { ref: given, ...body } = sent;
    const own = "ref" in sent ? ref(given) : undefined;
    if (own?.ok === false) return refuse("bad request", own.error);
    const isControl = CONTROL.includes(body["type"]);
    if (isControl && !operator) return refuse("not allowed", "only the operator of this server can do this");
    const key = own === undefined ? undefined : refKey(isControl ? OPERATOR : who, own.value);
    const before = key === undefined ? undefined : this.refs.get(key);
    // This comes before the limit and everything else that can refuse: the sender must not be told "refused" about a
    // command that is in the log.
    if (before !== undefined) return this.isCommand(before, body) ? { ok: true, value: before } : refuse("used", "this ref belongs to another command");

    if (!this.withinLimit(who)) return refuse("too fast", `at most ${PER_SECOND} commands a second`);
    let raw: Record<string, unknown> = body;
    if (NEW_ORDERS.includes(body["type"])) {
      if ("orderId" in body || "participant" in body) return refuse("bad request", "the server gives a new order its orderId and participant");
      raw = { ...body, orderId: this.nextId, participant: who };
    } else if (!isControl && "orderId" in body) {
      const owner = this.exchange.current().book.ownerOf(body["orderId"] as OrderId);
      if (owner === undefined) return refuse("unknown order", `there is no order ${JSON.stringify(body["orderId"])}`);
      if (owner !== who) return refuse("not allowed", `order ${JSON.stringify(body["orderId"])} belongs to somebody else`);
    }
    const command = parseCommand(raw);
    if (!command.ok) return refuse("bad request", command.error);
    const { event } = this.exchange.submit(command.value, own?.value); // throws if the disk fails; then the process has to end (D39, D49)
    if (raw !== body) this.nextId++;
    this.lines.push(encodeEvent(event));
    if (key !== undefined) this.refs.set(key, event.seq);
    if (event.seq % CHECK_EVERY === 0) this.check();
    this.wakeAll();
    return { ok: true, value: event.seq };
  }

  /** Is event `seq` what somebody gets who sends `body`? A new order has got its orderId and participant from the server. */
  private isCommand(seq: number, body: Record<string, unknown>): boolean {
    const event = parseEventLine(this.lines[seq - 1] as string);
    if (!event.ok) return false;
    const first = event.value.command;
    const again = parseCommand("participant" in first ? { orderId: first.orderId, participant: first.participant, ...body } : body);
    return again.ok && JSON.stringify(again.value) === JSON.stringify(first);
  }

  /** Who sent a command of the log. Only its owner can cancel or amend an order. */
  private senderOf(command: EngineCommand): string {
    if ("participant" in command) return command.participant;
    return ("orderId" in command ? this.exchange.current().book.ownerOf(command.orderId) : undefined) ?? OPERATOR;
  }

  private withinLimit(who: ParticipantId): boolean {
    if (who === HOUSE.maker || who === HOUSE.taker) return true;
    const now = this.clock.now();
    const b = this.budget.get(who) ?? { left: BURST, at: now };
    b.left = Math.min(BURST, b.left + (Math.max(0, now - b.at) * PER_SECOND) / 1000); // somebody may set the clock back
    b.at = now;
    this.budget.set(who, b);
    if (b.left < 1) return false;
    b.left -= 1;
    return true;
  }

  private check(): void {
    const state = this.exchange.current();
    this.checks.set(state.lastSeq, { seq: state.lastSeq, stateHash: stateHash(state) });
  }

  // ---------- the log ----------

  /** What came after the client's last event; undefined if that event is not one of this log. */
  read(from: Cursor): LogReply | undefined {
    if (from.after > this.lines.length) return undefined;
    if (from.after > 0 && crcOf(this.lines[from.after - 1] as string) !== from.crc) return undefined;
    const lines = this.lines.slice(from.after, from.after + MAX_LINES);
    const end = from.after + lines.length;
    // A client that has just come gets a hash at once, the others the one of every CHECK_EVERY-th event.
    if (from.after === 0 && end === this.last()) this.check();
    const check = this.checks.get(end) ?? this.checks.get(end - (end % CHECK_EVERY));
    return { lines, last: this.last(), online: this.online(), ...(check === undefined || check.seq <= from.after ? {} : { check }) };
  }

  /** Resolves when there is an event after `after`, when somebody new comes, when `signal` is aborted, or when the market closes. */
  news(after: number, signal: AbortSignal): Promise<void> {
    if (this.closed || signal.aborted || this.lines.length > after) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        this.sleeping.delete(wake);
        resolve();
      };
      this.sleeping.add(wake);
      signal.addEventListener("abort", wake);
    });
  }

  /** How many clients wait for the next event. */
  waiting(): number {
    return this.sleeping.size;
  }

  private wakeAll(): void {
    for (const wake of [...this.sleeping]) wake();
  }

  // ---------- views ----------

  book() {
    return this.exchange.current().book.snapshot();
  }

  last(): number {
    return this.lines.length;
  }

  phase(): PhaseName {
    return phaseName(this.exchange.current().phase);
  }

  lastPrice(): number | undefined {
    return this.exchange.current().risk.lastTradePrice;
  }

  /** What recovery found when the market was opened. */
  recovered() {
    return this.exchange.recovered;
  }

  /** Accept nothing more, let everybody go who waits, and write a snapshot so that the next start is quick. */
  close(): void {
    this.closed = true;
    this.wakeAll();
    this.exchange.snapshot();
  }
}
