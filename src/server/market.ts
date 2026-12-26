// THE SHARED MARKET (D58): one durable exchange for everybody who is connected. Nothing here knows HTTP;
// src/server/http.ts turns requests into calls of this class.
//
// A client gets the log itself and replays it through the same engine (src/server/replica.ts), so every browser holds a
// copy of the server's market. The engine trusts its input, so this class checks what the engine does not:
//   - who it is: a name belongs to whoever took it first (src/server/names.ts, D75). Everybody can read the log, so it does not have the
//     name, but a pseudonym (D91). `ParticipantId` is always what stands in the log;
//   - whose order it is: only its owner can cancel or amend it (the engine lets anybody, D19);
//   - the id: the server numbers new orders;
//   - how often: a command that comes again with the same ref is not a new one (D59);
//   - how much: a limit on commands per trader and second.
// Everything else (prices, quantities, risk limits, phases) is the engine's answer, and it is in the log.

import { randomInt } from "node:crypto";
import { phaseName } from "../auction/phase.js";
import { Answers } from "./answers.js";
import { Budgets, type Rate } from "./limits.js";
import { DurableExchange } from "../exchange/durableExchange.js";
import { encodeEvent, LEGACY_PARTICIPANT, parseCommand, parseEventLine, type Durability } from "../log/eventLog.js";
import type { Head } from "../storage/chain.js";
import { joinPath, type FileSystem } from "../storage/fs.js";
import { LOG_NAME, type RecoverOptions } from "../storage/recovery.js";
import type { QuickRecord } from "../log/quickRecord.js";
import { allowsCancels, type EngineState } from "../engine/engine.js";
import { stateHash, type Checkpoint } from "../replay/replay.js";
import type { Clock } from "../sequencer/sequencer.js";
import { isNewOrder, participantId, ref, type EngineCommand, type OrderId, type Output, type ParticipantId, type PhaseName, type Ref, type RiskConfig, type SeqNo, type SequencedEvent } from "../domain/types.js";
import { History } from "./history.js";
import { Names, RETURN_MS } from "./names.js";
import { RefHash, RefTable } from "./refTable.js";
import { encodeState, type StateReply } from "./startState.js";
import { crcOf, HAS_PASSWORD, looksLikePseudonym, type AliveReply, type Cursor, type JoinReply, type LogReply, type Why } from "./protocol.js";

export type Answer<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly why: Why; readonly error: string };
const refuse = (why: Why, error: string): Answer<never> => ({ ok: false, why, error });

/** The state hash is computed after every CHECK_EVERY-th event, so that clients can compare their copy. */
export const CHECK_EVERY = 25;
/**
 * The hash goes over every order id that was ever used, so it takes longer the older the market is. With more ids than this it
 * is computed half as often, with twice as many again half as often, and so on. So its share of the work stays the same (D68).
 */
export const IDS_PER_CHECK = 25_000;
export function checkEvery(ids: number): number {
  let every = CHECK_EVERY;
  for (let n = ids; n > IDS_PER_CHECK; n /= 2) every *= 2;
  return every;
}
/** Most events in one reply. A client that is far behind asks again. */
export const MAX_LINES = 2000;
/** So many state hashes are kept, the newest ones. */
const MAX_CHECKS = 300;
const MAX_NAMES = 1000;
/** So long a name without a command in the log stays with whoever took it, after he was last seen. Then others can have it. */
export const UNUSED_NAME_MS = 60 * 60_000;
/** So many newcomers are told of at once; after that one time in TELL_EVERY_MS for all of them together (D82). */
export const TELLS_AT_ONCE = 10;
export const TELL_EVERY_MS = 500;
/** A trader may send BURST commands at once, and gets PER_SECOND new ones every second. */
export const BURST = 20;
export const PER_SECOND = 5;
/** Cancelling all of his orders is not counted there but here (D88): the one who has to do it may have a program that sends without a pause. */
export const STOPS: Rate = { burst: 3, perSecond: 0.5 };
/** A client asks again at least every 25 seconds (src/server/http.ts), so after this time it is gone. */
const GONE_AFTER_MS = 40_000;

/** The market's own traders (src/server/house.ts). Nobody else can take their names. */
export const HOUSE = { maker: "House maker" as ParticipantId, taker: "House taker" as ParticipantId };

/** Nobody can take these names, and no token is good for them, whoever has made it. */
const NOBODYS: readonly ParticipantId[] = [LEGACY_PARTICIPANT, HOUSE.maker, HOUSE.taker];
const isNobody = (name: ParticipantId): boolean => NOBODYS.some((n) => n.toLowerCase() === name.toLowerCase());

/** The first event of a new market: risk limits, so that one trader can't spoil it for the others (D32). */
export const LIMITS = {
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
  readonly snapshotGrowth?: number; // D69
  /** This is the market of one machine of a cluster: events and names come from the leader, and nothing is written here by itself (D83). */
  readonly inCluster?: boolean;
  /** Is called for every event that comes while the market is open, when it is in the log and applied (src/server/watch.ts). */
  readonly onEvent?: (event: SequencedEvent, outputs: readonly Output[]) => void;
  /** Only for a simulation: see `NamesOptions`. */
  readonly random?: (below: number) => number;
};

/** A command that may be written into the log, with the place of an earlier one that was the same, if there was one. */
export type Prepared = { readonly known: number } | { readonly command: EngineCommand; readonly ref: Ref | undefined; readonly sender: string; readonly newId: boolean };
/** What the leader of a cluster has written down, and what is not in the market yet. */
export type Ahead = { readonly nextId: number; find(sender: string, ref: string): { readonly seq: number; readonly command: EngineCommand } | undefined };

const NEW_ORDERS: readonly unknown[] = ["NewLimit", "NewMarket", "NewIOC", "NewFOK"];
/** Only the operator can send these. */
const CONTROL: readonly unknown[] = ["PhaseChange", "ConfigSet", "Halt", "Resume", "OperatorCancel", "Disable", "Enable"];
/** These say about whom they are, and he has to be somebody. */
const ABOUT_ONE: readonly unknown[] = ["OperatorCancel", "Disable", "Enable"];
/** A trader in the log, and the name that he has taken (D91). */
export type Pseudonym = { readonly participant: ParticipantId; readonly name: ParticipantId };
/** All operators together count as one more sender. No trader can have this name. */
const OPERATOR = "";
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * For which limit of all traders together does this command count (D88)? Whoever wants to cancel all of his orders must get through also when the
 * market gets too many others, so these have a limit of their own. What the operator does counts for none.
 */
export function countsFor(sent: unknown, operator: boolean): "orders" | "stops" | "nothing" {
  const type = isObject(sent) ? sent["type"] : undefined;
  if (type === "CancelAll") return "stops";
  return operator && CONTROL.includes(type) ? "nothing" : "orders";
}

/** Who has sent a command that is in the log. A cancel and an amend do not say it: that is the owner of the order. */
function senderOf(command: EngineCommand, ownerOf: (id: OrderId) => ParticipantId | undefined): string {
  if (command.type === "Cancel" || command.type === "Amend") return ownerOf(command.orderId) ?? OPERATOR;
  return isNewOrder(command) || command.type === "CancelAll" ? command.participant : OPERATOR; // the participant in an OperatorCancel has not sent it
}
/** It said what should be left. If the order was filled while the amend was on its way, that was more than its sender wanted. */
const OLD_QTY = "newQty is not taken any more: send newTotalQty, the whole order with what it has filled. A page that sends it is an old one, so load it again";

/** Would `body` give this command? A new order has got its orderId and participant from the server, and a CancelAll its participant. */
function isSame(first: EngineCommand, body: Record<string, unknown>): boolean {
  const given = isNewOrder(first) ? { orderId: first.orderId, participant: first.participant } : first.type === "CancelAll" ? { participant: first.participant } : {};
  const again = parseCommand({ ...given, ...body });
  return again.ok && JSON.stringify(again.value) === JSON.stringify(first);
}

/** What has to be known about the commands in the log, collected while recovery goes through it. */
class Commands {
  nextId = 1;
  private readonly refs = new RefTable();
  /** Cancels and amends do not say who sent them. That is the owner of the order, who is known at the end if he is not known now. */
  private readonly open: { readonly ref: string; readonly seq: number; readonly orderId: OrderId }[] = [];

  constructor(
    private readonly hash: RefHash,
    private readonly ownerOf: (id: OrderId) => ParticipantId | undefined,
  ) {}

  /** A usual record of the log, as it is in the file. */
  quick(r: QuickRecord, bytes: Uint8Array): void {
    this.nextId = Math.max(this.nextId, r.orderId + 1);
    if (r.refTo === 0) return;
    if (!r.isCancelOrAmend()) return this.put(this.hash.senderBytes(bytes, r.whoFrom, r.whoTo).refBytes(bytes, r.refFrom, r.refTo), r.seq);
    const orderId = r.orderId as OrderId;
    const owner = this.ownerOf(orderId);
    if (owner === undefined) this.open.push({ ref: r.ref(bytes), seq: r.seq, orderId });
    else this.put(this.hash.sender(owner).refBytes(bytes, r.refFrom, r.refTo), r.seq);
  }
  event({ command, ref, seq }: SequencedEvent): void {
    if ("orderId" in command) this.nextId = Math.max(this.nextId, command.orderId + 1);
    if (ref === undefined) return;
    if (command.type === "Cancel" || command.type === "Amend") this.open.push({ ref, seq, orderId: command.orderId });
    else this.add(senderOf(command, () => undefined), ref, seq);
  }
  resolve(ownerOf: (id: OrderId) => ParticipantId | undefined): void {
    for (const { ref, seq, orderId } of this.open.splice(0)) this.add(ownerOf(orderId) ?? OPERATOR, ref, seq);
  }

  /** The command `seq` was sent by `sender` with this ref. */
  add(sender: string, ref: string, seq: number): void {
    this.put(this.hash.sender(sender).ref(ref), seq);
  }
  /** The seq of the command that `sender` has sent with this ref. `is` looks into the log if the command there is from him and has the ref. */
  find(sender: string, ref: string, is: (seq: number) => boolean): number | undefined {
    const h = this.hash.sender(sender).ref(ref);
    return this.refs.find(h.part(), h.tag(), is);
  }
  private put(h: RefHash, seq: number): void {
    this.refs.add(h.part(), h.tag(), seq);
  }
  /** How many refs there are, and how many bytes they need. */
  size(): { readonly refs: number; readonly bytes: number } {
    return { refs: this.refs.size(), bytes: this.refs.bytes() };
  }
}

export class Market {
  /** The last state hashes that were computed, the newest one at the end. */
  private readonly checks: Checkpoint[] = [];
  private readonly sleeping = new Set<() => void>();
  private readonly seen = new Map<ParticipantId, number>();
  private readonly budget = new Map<ParticipantId, { left: number; at: number }>();
  private readonly stops: Budgets;
  /**
   * Names, not pseudonyms, and in lower case: "vikram" and "Vikram" would look like the same trader. The number says when a name without a
   * command in the log was used last; such a name is not there for ever.
   */
  private readonly taken = new Map<string, number>();
  private told = 0;
  private tells = TELLS_AT_ONCE;
  private toldAt = 0;
  private telling: NodeJS.Timeout | undefined;
  private start: StateReply | undefined;
  private closed = false;
  private openNames: ((used: readonly ParticipantId[]) => Names) | undefined;
  private failed = false;

  /** Recover the market in `dir`, or start a new one there. */
  static open(o: MarketOptions): Market {
    const { durability = { kind: "per-event" }, snapshotEvery = 1000, snapshotGrowth = 0.25 } = o;
    const hash = new RefHash(randomInt(2 ** 32), randomInt(2 ** 32));
    let history = new History(o.fs, joinPath(o.dir, LOG_NAME));
    let commands = new Commands(hash, () => undefined);
    const answers = new Answers();
    const follow: RecoverOptions["follow"] = (ownerOf) => {
      history = new History(o.fs, joinPath(o.dir, LOG_NAME));
      commands = new Commands(hash, ownerOf);
      return {
        quick: (r, bytes, length) => (history.skip(length), commands.quick(r, bytes)),
        event: (event, line) => (history.skip(line.length + 1), commands.event(event)),
      };
    };
    const exchange = DurableExchange.open(o.fs, o.dir, o.clock, { durability, snapshotEvery, snapshotGrowth, chain: true, follow, answered: (event, outputs) => answers.keep(event, outputs) });
    const used = [...exchange.current().book.participants()].filter((name) => !isNobody(name));
    const names = Names.open(o.fs, o.dir, o.makeKey, used, () => o.clock.now(), o.random);
    const market = new Market(exchange, names, o.clock, history, commands, answers, durability, o.onEvent);
    if (o.inCluster === true) {
      market.openNames = (used) => Names.open(o.fs, o.dir, o.makeKey, used, () => o.clock.now(), o.random);
      market.reserveNames(names.kept());
    }
    if (market.last() === 0 && o.inCluster !== true) market.submit(HOUSE.maker, LIMITS, true);
    return market;
  }

  private constructor(
    private readonly exchange: DurableExchange,
    private names: Names,
    private readonly clock: Clock,
    private readonly history: History,
    private readonly commands: Commands,
    private readonly answers: Answers,
    private readonly durability: Durability,
    private readonly onEvent: MarketOptions["onEvent"],
  ) {
    const { book } = exchange.current();
    this.stops = new Budgets(STOPS, () => clock.now());
    commands.resolve((id) => book.ownerOf(id));
    for (const who of [...book.participants(), ...NOBODYS]) this.taken.set(this.keyOf(who), Infinity);
    this.reserveNames(names.withPassword());
  }

  // ---------- traders ----------

  /** The name of whoever is in the log as `who`, as names are taken. */
  private keyOf(who: ParticipantId): string {
    return this.names.nameOf(who).toLowerCase();
  }

  /** Take a name, or come back to one with a token of it, which can be an older one. The answer has a new token, and what stands in the log for him. */
  join(name: unknown, token: unknown, mayBeNew = true): Answer<JoinReply> {
    const p = participantId(typeof name === "string" ? name : "");
    if (!p.ok) return refuse("bad request", p.error);
    if (!this.isBack(name, token)) {
      if (looksLikePseudonym(p.value)) return refuse("bad request", "a name can't look like the pseudonyms that this server gives");
      if (this.names.passwordOf(p.value) !== undefined) return refuse("taken", `the name ${p.value} ${HAS_PASSWORD}`);
      if (this.isTaken(p.value)) return refuse("taken", `somebody else has the name ${p.value} on this server`);
      if (!mayBeNew) return refuse("not allowed", "this server does not give a new name to everybody who comes: sign in, make an account, or ask the operator");
      if (this.taken.size >= MAX_NAMES) this.freeUnused();
      if (this.taken.size >= MAX_NAMES) return refuse("full", "this server has no room for more names");
      this.names.claim(p.value); // tokens of somebody who had it before are worthless now
      this.taken.set(p.value.toLowerCase(), this.clock.now());
    }
    return { ok: true, value: this.tokenFor(p.value) };
  }

  /** Is this somebody who has the name already, with a token of it that is not too old for getting a new one? */
  isBack(name: unknown, token: unknown): boolean {
    if (typeof token !== "string" || token.length > 200) return false;
    const owner = this.names.owner(token, RETURN_MS);
    return owner !== undefined && this.names.nameOf(owner) === name && this.isStillHis(owner);
  }

  /** Whose token this is, if it is good for a request. */
  who(token: string | undefined): ParticipantId | undefined {
    const who = token === undefined ? undefined : this.names.owner(token);
    return who !== undefined && this.isStillHis(who) ? who : undefined;
  }

  /**
   * Make all tokens of a trader worthless, for example because one was stolen, and give a new one to whoever asked for this. `who` can be his name,
   * too: the operator knows both. `password`: the record of a new one, or null if he shall have none any more (D95).
   */
  revoke(who: ParticipantId, password?: string | null): Answer<JoinReply> {
    const trader = this.traderFor(who);
    if (trader === undefined) return refuse("bad request", "nobody has this name");
    this.write(() => this.names.revoke(trader, password));
    this.reserveNames(this.names.withPassword());
    this.wakeAll(); // whoever waits with an old token is told now
    return { ok: true, value: this.tokenFor(trader) };
  }

  /** Take a name that nobody has, with the record of a password for it. It is his for good at once, also without a command in the log (D95). */
  register(name: unknown, password: string): Answer<JoinReply> {
    const taken = this.join(name, undefined);
    return taken.ok ? this.revoke(taken.value.participant as ParticipantId, password) : taken;
  }
  /** A token for somebody who has just proved with his password that this name is his. */
  signIn(name: ParticipantId): JoinReply {
    return this.tokenFor(this.names.inLog(name) as ParticipantId);
  }
  passwordOf(name: string): string | undefined {
    return this.names.passwordOf(name);
  }
  nameOf(who: ParticipantId): ParticipantId {
    return this.names.nameOf(who);
  }
  /** Is this token, whoever holds it, one of the trader who is known as `who`, or is it about somebody else? */
  isOf(who: ParticipantId, token: string | undefined): boolean {
    const trader = this.traderFor(who);
    return trader !== undefined && trader === this.who(token);
  }

  /** A trader as he is in the log. Undefined if nobody has this name or pseudonym, or nobody can have it. */
  private traderFor(who: ParticipantId): ParticipantId | undefined {
    const trader = this.inLog(who);
    return trader === undefined || isNobody(trader) ? undefined : trader;
  }
  /** The same, also for the traders of the house. The operator may write a name differently than its owner. */
  private inLog(who: string): ParticipantId | undefined {
    const { book, disabled } = this.exchange.current(); // somebody can be disabled before his first order, and then the names do not know him after a restart
    const known = [...book.participants(), ...disabled.keys(), ...NOBODYS].find((p) => p.toLowerCase() === who.toLowerCase());
    return known ?? this.names.inLog(who) ?? (this.taken.has(who.toLowerCase()) ? (who as ParticipantId) : undefined);
  }

  /** Whose pseudonym is whose. Only for the operator, and for nobody else: the traders do not know it of each other (D91). */
  pseudonyms(): readonly Pseudonym[] {
    return this.names.pseudonyms();
  }

  /** Is the owner of a good token really the one who has the name? If nobody has it, he has it from now on. */
  private isStillHis(who: ParticipantId): boolean {
    const key = this.keyOf(who);
    if (isNobody(key as ParticipantId)) return false;
    const used = this.taken.get(key);
    if (used === undefined && this.taken.size >= MAX_NAMES) return false;
    if (used !== Infinity) this.taken.set(key, this.clock.now());
    return true;
  }

  private isTaken(name: ParticipantId): boolean {
    const used = this.taken.get(name.toLowerCase());
    return used !== undefined && this.clock.now() - used < UNUSED_NAME_MS;
  }

  private freeUnused(): void {
    for (const [name, used] of this.taken) {
      if (this.clock.now() - used < UNUSED_NAME_MS) continue;
      this.taken.delete(name);
      this.names.forget(name);
    }
  }

  /** Note that a trader is still there. If he has just come, the ones who wait get an answer, with the new number. */
  see(who: ParticipantId): void {
    const isNew = !this.seen.has(who);
    this.seen.set(who, this.clock.now());
    if (isNew) this.tell();
  }

  /** How many traders are connected, as far as it was told: see `tell`. */
  online(): number {
    const now = this.clock.now();
    for (const [who, at] of this.seen) if (now - at > GONE_AFTER_MS) this.seen.delete(who);
    return Math.min(this.seen.size, this.told);
  }

  /**
   * Tell everybody who waits how many there are now. If many come at the same moment, for example after a restart, only the first few are
   * told of at once, and then all others together (D82). Otherwise every newcomer would be an answer to everybody: 500 of them were a
   * quarter of a million answers, and for seconds no order got through.
   */
  private tell(): void {
    if (this.telling !== undefined) return;
    const now = performance.now();
    this.tells = Math.min(TELLS_AT_ONCE, this.tells + (now - this.toldAt) / TELL_EVERY_MS);
    this.toldAt = now;
    const say = (): void => {
      this.telling = undefined;
      this.told = this.seen.size;
      this.wakeAll();
    };
    if (this.tells >= 1) {
      this.tells--;
      say();
    } else this.telling = setTimeout(say, TELL_EVERY_MS).unref();
  }

  // ---------- commands ----------

  /**
   * A command as a client sends it: the fields of the log, but a new order has no orderId and no participant. Returns its
   * seq. It may have a ref, a number of the sender's own. If the same command comes again with it, nothing happens, and the
   * answer is the seq of the first one, whatever has changed since then (D59).
   */
  submit(who: ParticipantId, sent: unknown, operator = false): Answer<number> {
    const last = this.last();
    const answer = this.enter(who, sent, operator);
    if (this.last() > last) this.wakeAll();
    return answer;
  }

  /** May commands that wait at the same moment share one fsync (D98)? */
  inGroups(): boolean {
    return this.durability.kind === "group";
  }

  /**
   * The same for many, one after the other, with one fsync at the end (D98). When this returns, all of them are on the disk, and before that nobody
   * can hear of any. If the disk fails, this throws, and nobody knows which of them are there: then none is confirmed. A command that fails
   * because of a mistake in this program is given back as an error, and the others go on.
   */
  submitAll(commands: readonly { readonly who: ParticipantId; readonly sent: unknown; readonly operator: boolean }[]): (Answer<number> | Error)[] {
    const last = this.last();
    const answers = this.write(() => {
      const list: (Answer<number> | Error)[] = [];
      this.exchange.submitTogether(() => {
        for (const { who, sent, operator } of commands) {
          try {
            list.push(this.enter(who, sent, operator));
          } catch (e) {
            if (this.failed) throw e;
            list.push(e instanceof Error ? e : new Error(String(e)));
          }
        }
      });
      return list;
    });
    if (this.last() > last) this.wakeAll();
    return answers;
  }

  /** Check a command, and write it down if it is good. The ones who wait are not told yet. */
  private enter(who: ParticipantId, sent: unknown, operator: boolean): Answer<number> {
    const p = this.prepare(who, sent, operator);
    if (!p.ok) return p;
    if ("known" in p.value) return { ok: true, value: p.value.known };
    const { command, ref: own, sender } = p.value;
    const seq = this.write(() => {
      if (sender === who && !isNobody(who) && this.taken.get(this.keyOf(who)) !== Infinity) this.names.keep(who);
      const { event, outputs } = this.exchange.submit(command, own);
      this.took(event, outputs);
      return event.seq;
    });
    return { ok: true, value: seq };
  }

  /** The next event of a cluster, which is committed. It is durable and applied when this returns (D83). */
  apply(event: SequencedEvent): void {
    this.applyAll([event]);
  }
  /** The same for many, which are durable together at the end. */
  applyAll(events: readonly SequencedEvent[]): void {
    this.write(() =>
      this.exchange.takeAll(() => {
        const last = events.at(-1)?.seq ?? 0;
        for (const event of events) this.took(event, this.exchange.take(event), last);
      }),
    );
    this.wakeAll();
  }

  /** The event is in the log and applied. */
  private took(event: SequencedEvent, outputs: readonly Output[], last: number = event.seq): void {
    const { command } = event;
    if ("orderId" in command) this.commands.nextId = Math.max(this.commands.nextId, command.orderId + 1);
    const { book } = this.exchange.current();
    const sender = senderOf(command, (id) => book.ownerOf(id));
    if (sender !== OPERATOR) this.taken.set(this.keyOf(sender as ParticipantId), Infinity); // for good, also after a restart
    this.history.add(encodeEvent(event));
    if (event.ref !== undefined) this.commands.add(sender, event.ref, event.seq);
    this.answers.keep(event, outputs);
    this.onEvent?.(event, outputs);
    // Of many events that come together only the newest hash is of use: nobody asks for the others.
    const every = checkEvery(book.idCount());
    if (event.seq % every === 0 && event.seq + every > last) this.check();
  }

  // ---------- whoever is gone (src/server/absent.ts, D94) ----------

  /** Everybody who has asked for it that his orders are cancelled when nothing is heard from him, and after how many seconds. */
  timers(): ReadonlyMap<ParticipantId, number> {
    return this.names.timers();
  }
  cancelAfter(who: ParticipantId): AliveReply {
    return { cancelAfter: this.names.timers().get(who) ?? 0 };
  }
  setCancelAfter(who: ParticipantId, seconds: number): Answer<AliveReply> {
    this.write(() => this.names.setCancelAfter(who, seconds));
    return { ok: true, value: this.cancelAfter(who) };
  }
  lineToCancelAfter(who: ParticipantId, seconds: number): string {
    return this.names.lineToCancelAfter(who, seconds);
  }
  /** Has he an open order, and could he cancel it now himself? In the last part of an auction nobody can. */
  canCancelNow(who: ParticipantId): boolean {
    const { book, phase } = this.exchange.current();
    if (!allowsCancels(phase)) return false;
    return book.openQty(who, "Buy", undefined) + book.openQty(who, "Sell", undefined) > 0 || (phase.kind === "ClosingAuction" && phase.atAuction.some((o) => o.participant === who));
  }

  /** What `names.key` needs before the first command of this trader is in the log; undefined if it is there. */
  lineToKeep(who: ParticipantId): string | undefined {
    return isNobody(who) ? undefined : this.names.lineToKeep(who);
  }
  /** What makes all tokens of a trader worthless, and how he is in the log. */
  lineToRevoke(who: ParticipantId, password?: string | null): Answer<{ readonly trader: ParticipantId; readonly line: string }> {
    const trader = this.traderFor(who);
    return trader === undefined ? refuse("bad request", "nobody has this name") : { ok: true, value: { trader, line: this.names.lineToRevoke(trader, password) } };
  }
  /** Such a line, once it is committed. */
  acceptName(line: string): void {
    this.write(() => this.names.accept(line));
    this.reserveNames(this.names.kept());
    this.wakeAll();
  }
  /** The file with the names has become another one (D85). */
  readNames(): void {
    if (this.openNames !== undefined) this.names = this.openNames([...this.exchange.current().book.participants()].filter((name) => !isNobody(name)));
    for (const { participant } of this.names.pseudonyms()) this.taken.delete(participant.toLowerCase()); // its event came before its name was known here
    this.reserveNames(this.names.kept());
  }
  /**
   * These names are taken for good. In a cluster it is every name with a claim in the file, because a new claim for it would only be on one machine;
   * on a single machine the ones with a password, and the ones with a command in the log, which the constructor knows.
   */
  private reserveNames(names: Iterable<string>): void {
    for (const name of names) this.taken.set(name, Infinity);
  }
  /** A new token for somebody who has proved who he is. */
  tokenFor(who: ParticipantId): JoinReply {
    const token = this.names.token(who); // first of all: whoever has no claim gets one with it
    const participant = this.names.inLog(who) as ParticipantId;
    const name = this.names.nameOf(participant);
    return { participant, name, token, ...(this.names.passwordOf(name) === undefined ? {} : { hasPassword: true }) };
  }

  /**
   * Check a command, as `submit` does, but write nothing. `ahead`: what is on its way into the log. A command that is there already is
   * `known` with the place that it will have.
   */
  prepare(who: ParticipantId, sent: unknown, operator = false, ahead?: Ahead): Answer<Prepared> {
    if (this.closed) return refuse("stopped", "the server is closing");
    if (this.names.isHidden(who)) throw new Error("a command came with a name in place of the pseudonym"); // a mistake in this program; it would be in the log for ever
    if (!isObject(sent)) return refuse("bad request", "a command is a JSON object");
    const { ref: given, ...body } = sent;
    const own = "ref" in sent ? ref(given) : undefined;
    if (own?.ok === false) return refuse("bad request", own.error);
    const isControl = CONTROL.includes(body["type"]);
    if (isControl && !operator) return refuse("not allowed", "only the operator of this server can do this");
    const sender = isControl ? OPERATOR : who;
    const before = own === undefined ? undefined : this.commands.find(sender, own.value, (seq) => this.isFrom(seq, sender, own.value));
    const flying = own === undefined ? undefined : ahead?.find(sender, own.value);
    if (flying !== undefined) return isSame(flying.command, body) ? { ok: true, value: { known: flying.seq } } : refuse("used", "this ref belongs to another command");
    // This comes before the limit and everything else that can refuse: the sender must not be told "refused" about a
    // command that is in the log.
    if (before !== undefined) return this.isCommand(before, body) ? { ok: true, value: { known: before } } : refuse("used", "this ref belongs to another command");

    // The engine refuses his orders, too (D92). But a program that goes on sending must not fill the log with that.
    const since = isControl ? undefined : this.exchange.current().disabled.get(who);
    if (since !== undefined) return refuse("disabled", `the operator has disabled you since event ${since}`);
    if (body["type"] === "CancelAll") {
      if (!this.stops.take(who)) return refuse("too fast", `at most ${STOPS.burst} times at once, and then one every ${1 / STOPS.perSecond} seconds`);
    } else if (!isControl && !this.withinLimit(who)) return refuse("too fast", `at most ${PER_SECOND} commands a second`);
    let raw: Record<string, unknown> = body;
    if (NEW_ORDERS.includes(body["type"])) {
      if ("orderId" in body || "participant" in body) return refuse("bad request", "the server gives a new order its orderId and participant");
      raw = { ...body, orderId: ahead?.nextId ?? this.commands.nextId, participant: who };
    } else if (body["type"] === "CancelAll") {
      if ("participant" in body && body["participant"] !== who) return refuse("not allowed", "these are not your orders. Only the operator can cancel all orders of somebody else");
      raw = { ...body, participant: who };
    } else if (ABOUT_ONE.includes(body["type"]) && typeof body["participant"] === "string") {
      const wrong = this.notInLog(body["participant"]);
      if (wrong !== undefined) return refuse("bad request", wrong);
    } else if (!isControl && "orderId" in body) {
      const owner = this.exchange.current().book.ownerOf(body["orderId"] as OrderId);
      if (owner === undefined) return refuse("unknown order", `there is no order ${JSON.stringify(body["orderId"])}`);
      if (owner !== who) return refuse("not allowed", `order ${JSON.stringify(body["orderId"])} belongs to somebody else`);
    }
    // D87. The log reader takes it, for logs that are older.
    if (body["type"] === "Amend" && "newQty" in body) return refuse("bad request", OLD_QTY);
    const command = parseCommand(raw);
    if (!command.ok) return refuse("bad request", command.error);
    if (command.value.type === "ConfigSet") {
      const has = (config: RiskConfig, who: string): boolean => config.overrides?.some((o) => o.participant === who) === true;
      for (const { participant } of command.value.config.overrides ?? []) {
        if (has(this.exchange.current().risk.config, participant) && !this.names.isHidden(participant)) continue; // it is only sent again
        const wrong = this.notInLog(participant);
        if (wrong !== undefined) return refuse("bad request", wrong);
      }
    }
    return { ok: true, value: { command: command.value, ref: own?.value, sender, newId: isNewOrder(command.value) } };
  }

  /**
   * What is wrong with a trader whom the operator names in a command; undefined if he is in the log exactly like that. Otherwise the command would
   * do nothing, and the operator has to know that at once. And a name that has a pseudonym must not get into the log.
   */
  private notInLog(who: string): string | undefined {
    const right = this.inLog(who);
    if (right === who) return undefined;
    if (this.names.isHidden(who)) return `${who} is ${right} in the log: send that`;
    return `nobody has the name ${who}${right === undefined ? "" : `, but there is ${right}`}`;
  }

  /**
   * Do something that ends on the disk. If it throws, nobody knows how far it has got. Then the process has to end (D39, D49), and
   * nothing more is written until somebody opens the market again.
   */
  private write<T>(work: () => T): T {
    if (this.failed) throw new Error("the market stopped after an error; open it again to recover");
    try {
      return work();
    } catch (e) {
      this.failed = true;
      throw e;
    }
  }

  /** Has something gone wrong while the market was written? */
  hasFailed(): boolean {
    return this.failed;
  }

  /** For what a trader does besides sending commands: it counts like one. */
  mayAct(who: ParticipantId): boolean {
    return this.withinLimit(who);
  }

  /** Is event `seq` a command that `sender` has sent with this ref? */
  private isFrom(seq: number, sender: string, ref: string): boolean {
    const event = parseEventLine(this.history.lines(seq, 1)[0] as string);
    if (!event.ok || event.value.ref !== ref) return false;
    return senderOf(event.value.command, (id) => this.exchange.current().book.ownerOf(id)) === sender;
  }

  /** The number of the next new order. */
  nextId(): number {
    return this.commands.nextId;
  }

  /** What the refs need in memory. */
  refs(): { readonly refs: number; readonly bytes: number } {
    return this.commands.size();
  }

  /** Is event `seq` what somebody gets who sends `body`? A new order has got its orderId and participant from the server. */
  private isCommand(seq: number, body: Record<string, unknown>): boolean {
    const event = parseEventLine(this.history.lines(seq, 1)[0] as string);
    return event.ok && isSame(event.value.command, body);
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
    if (this.checks.at(-1)?.seq === state.lastSeq) return;
    this.checks.push({ seq: state.lastSeq, stateHash: stateHash(state) });
    if (this.checks.length > MAX_CHECKS) this.checks.shift();
  }

  // ---------- the log ----------

  /** Is this event one of this log? */
  knows(from: Cursor): boolean {
    return from.after === 0 || (from.after <= this.last() && crcOf(this.history.lines(from.after, 1)[0] as string) === from.crc);
  }

  /** What came after the client's last event; undefined if that event is not one of this log. */
  read(from: Cursor): LogReply | undefined {
    if (!this.knows(from)) return undefined;
    const lines = this.history.lines(from.after + 1, MAX_LINES);
    const end = from.after + lines.length;
    // A client that has just come gets a hash at once, the others the last one that was computed.
    if (from.after === 0 && end === this.last()) this.check();
    const check = this.checks.filter((c) => c.seq <= end).at(-1);
    return { lines, last: this.last(), online: this.online(), ...(check === undefined || check.seq <= from.after ? {} : { check }) };
  }

  /**
   * The state for a client that does not want all of the log (D81). It can be a little old: then the client gets the rest as events. So
   * many clients that come together, or one that comes again and again, do not make the server compute it every time.
   */
  startState(): StateReply {
    const state = this.exchange.current();
    const old = this.start === undefined ? Infinity : state.lastSeq - this.start.after;
    if (this.start === undefined || old > Math.max(MAX_LINES, checkEvery(state.book.idCount()))) {
      this.check();
      this.start = encodeState(state, crcOf(this.history.lines(state.lastSeq, 1)[0] as string), (this.checks.at(-1) as Checkpoint).stateHash);
    }
    return this.start;
  }

  /** Resolves when there is an event after `after`, when somebody new comes, when `signal` is aborted, or when the market closes. */
  news(after: number, signal: AbortSignal): Promise<void> {
    if (this.closed || signal.aborted || this.last() > after) return Promise.resolve();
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

  // ---------- for the other machines of a cluster ----------

  /** Event `seq` as it is in the log. */
  lineOf(seq: number): string {
    return this.history.lines(seq, 1)[0] as string;
  }
  linesOf(first: number, n: number): string[] {
    return this.history.lines(first, n);
  }
  stateNow(): EngineState {
    return this.exchange.current();
  }
  newestCheck(): Checkpoint | undefined {
    return this.checks.at(-1);
  }
  checkAt(seq: number): Checkpoint | undefined {
    return this.checks.find((c) => c.seq === seq);
  }

  // ---------- views ----------

  /** For what everybody may see (src/server/publicData.ts). Never hand it out as it is. */
  state(): EngineState {
    return this.exchange.current();
  }
  book() {
    return this.exchange.current().book.snapshot();
  }

  last(): number {
    return this.history.last();
  }

  phase(): PhaseName {
    return phaseName(this.exchange.current().phase);
  }

  /** The event that has disabled this trader (D92); undefined if he is not disabled. */
  disabledSince(who: ParticipantId): SeqNo | undefined {
    return this.exchange.current().disabled.get(who);
  }

  /** The event that has halted the market (D88); 0 if it is not halted. */
  haltedAt(): SeqNo {
    return this.exchange.current().haltedAt;
  }

  /** What the engine has answered to a mass cancel, a halt or a resume (D88). Undefined for other events, and if it is not known any more. */
  answerTo(seq: number): readonly Output[] | undefined {
    return this.answers.to(seq);
  }

  lastPrice(): number | undefined {
    return this.exchange.current().risk.lastTradePrice;
  }

  /** For a program that watches the server (D93). */
  figures(): { readonly logBytes: number; readonly inSnapshot: number; readonly resting: number; readonly orders: number; readonly disabled: number; readonly names: number } {
    const { book, disabled } = this.exchange.current();
    return { logBytes: this.history.bytes(), inSnapshot: this.exchange.snapshotAt(), resting: book.restingCount(), orders: book.idCount(), disabled: disabled.size, names: this.taken.size };
  }
  /** Does the market take commands? Not any more after `close`, or after an error of the disk. */
  isOpen(): boolean {
    return !this.closed && !this.failed;
  }

  /** What recovery found when the market was opened. */
  chainNews() {
    return this.exchange.chainNews;
  }
  recovered() {
    return this.exchange.recovered;
  }

  /** Accept nothing more, let everybody go who waits, and write a snapshot so that the next start is quick. */
  close(): void {
    this.closed = true;
    this.wakeAll();
    if (!this.exchange.hasSnapshot()) this.exchange.snapshot();
    if (!this.failed) this.exchange.close();
  }

  // ---------- is this still the log that was written (src/storage/chain.ts, D97)? ----------

  /** To be called now and then: a head for what has come since the last one. Costs nothing if that is nothing. */
  seal(): void {
    if (!this.closed && !this.failed) this.write(() => this.exchange.seal());
  }
  /** The SHA-256 of the whole log, and after which event. */
  head(): Head {
    return this.exchange.head() as Head;
  }
}
