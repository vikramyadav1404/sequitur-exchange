// The market of a server (npm run serve, D58), if this page comes from one. The page keeps a copy of the server's market:
// it asks for the log, line by line, and the same engine replays it here (src/server/replica.ts). So all views are the ones
// of the exchange in the tab, and the server's state hashes show that both are the same.

import type { EngineState } from "../../../src/engine/engine.js";
import { err, isNewOrder, ok, type EngineCommand, type Result, type SequencedEvent } from "../../../src/domain/types.js";
import { Membership, type Ask, type TokenStore } from "../../../src/server/membership.js";
import { looksLikePseudonym, type AliveReply, type JoinReply, type LogReply, type NamesReply, type OrderReply, type Problem, type StatusReply } from "../../../src/server/protocol.js";
import { Replica } from "../../../src/server/replica.js";
import { decodeState } from "../../../src/server/startState.js";
import { compose, deliver, type Answer } from "../../../src/server/sender.js";
import { stateHash } from "../../../src/replay/replay.js";
import { MarketView, type HistoryEntry, type OnItsWay } from "./session.js";
import { bodyOf } from "./stop.js";

/** Who gets a new name on the server, and does it take passwords from here (D95)? */
export type Accounts = StatusReply["accounts"];
/** Is there a server behind this page? On a static site such as GitHub Pages there is none. */
export async function findServer(): Promise<Accounts | false> {
  if (import.meta.env.MODE === "production") return false; // `npm run build` is for a static site; the page of a server is built with --mode single
  try {
    const res = await fetch("api/status", { signal: AbortSignal.timeout(4_000) });
    const status = (await res.json()) as Partial<StatusReply>;
    return res.ok && status.market === "sequitur" && (status.accounts ?? { newNames: "open", passwords: false });
  } catch {
    return false;
  }
}

// The token proves that a name is ours (src/server/names.ts). It stays in this browser, so the name can be used again.
const tokenKey = (name: string) => `sequitur.token.${name}`;
const store: TokenStore & { forget(name: string): void } = {
  read: (name) => {
    try {
      return localStorage.getItem(tokenKey(name)) ?? undefined;
    } catch {
      return undefined;
    }
  },
  write: (name, token) => {
    try {
      localStorage.setItem(tokenKey(name), token);
    } catch {
      // Then the name is ours until the page is closed.
    }
  },
  forget: (name) => {
    try {
      localStorage.removeItem(tokenKey(name));
    } catch {
      // there is none
    }
  },
};
const ask: Ask = async (path, body, token) => {
  const key = operatorKey(); // the operator gets a new name also where not everybody does
  const headers = { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...(key === undefined ? {} : { "x-operator": key }) };
  return (await (await fetch(path, { method: "POST", headers, body: JSON.stringify(body) })).json()) as JoinReply | Problem;
};
/**
 * With more events than this a page does not replay all of them before it shows the market. It begins with the state that the server gives
 * (D81), and whoever wants to can still have every event replayed and compared.
 */
const MANY_EVENTS = 20_000;
/** A state that the server has given, to be compared when all events before it are replayed. */
export type Given = { readonly seq: number; readonly stateHash: string };
const UNREACHABLE = "the server can't be reached";

/** Take a name on the server, or come back to one that we have. */
export async function join(name: string): Promise<Result<Membership>> {
  try {
    return await Membership.join(name, { ask, store, now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) });
  } catch {
    return err(UNREACHABLE);
  }
}

/** Make an account, or sign in to one (D95). The token that we get is kept, so `join` takes us in with it. The result is the name as its owner has written it. */
export async function signIn(how: "register" | "login", name: string, password: string): Promise<Result<string>> {
  try {
    const headers = { "content-type": "application/json" };
    const r = (await (await fetch(`api/${how}`, { method: "POST", headers, body: JSON.stringify({ name, password }) })).json()) as JoinReply | Problem;
    if ("error" in r) return err(r.error);
    store.write(r.name, r.token);
    return ok(r.name);
  } catch {
    return err(UNREACHABLE);
  }
}

/**
 * The operator can hand a name to somebody with a link that ends with #token=<token>. It goes out of the address bar at once, and nothing happens before
 * whoever has opened it says that he wants to be that trader.
 */
export type Invitation = { readonly name: string; readonly accept: () => void };
export function invitation(): Invitation | undefined {
  const token = /^#token=([\w.-]{20,200})$/.exec(location.hash)?.[1];
  if (token === undefined) return undefined;
  history.replaceState(null, "", location.pathname);
  try {
    const name = new TextDecoder().decode(Uint8Array.from(atob((token.split(".")[0] as string).replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)));
    return { name, accept: () => store.write(name, token) };
  } catch {
    return undefined; // it is no token
  }
}

/** The operator's link ends with #operator=<key>. The key goes out of the address bar at once and stays in this tab. */
export function operatorKey(): string | undefined {
  const KEY = "sequitur.operator";
  const fromLink = /^#operator=([\w-]+)$/.exec(location.hash)?.[1];
  try {
    if (fromLink === undefined) return sessionStorage.getItem(KEY) ?? undefined;
    history.replaceState(null, "", location.pathname);
    sessionStorage.setItem(KEY, fromLink);
  } catch {
    // then the key is only good until the page is loaded again
  }
  return fromLink;
}

export type Connection = "connecting" | "live" | "lost" | "stopped";

const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };

export class RemoteSession extends MarketView {
  readonly shared = true;
  readonly isOperator: boolean;
  connection: Connection = "connecting";
  /** Traders on the server. */
  online = 0;
  /** Events that this copy does not have yet. */
  behind = 0;
  private copy: Replica;
  /** The state that this page has begun with, if it did not begin with the first event. */
  given: Given | undefined;
  /** The ref of the command that is on its way, and whom to tell when the log has it. */
  private waitsFor: { readonly ref: string; readonly found: (seq: number) => void } | undefined;
  /** The names behind the pseudonyms, as far as this page may know them. */
  private readonly names = new Map<string, string>();
  private asksForNames = false;
  private stopped = false;
  private hashedAt = 0;
  private end: () => void = () => {};
  /** Resolves when this copy can't go on. */
  private readonly ended = new Promise<"ended">((resolve) => (this.end = () => resolve("ended")));

  /**
   * `onBroken` is called when this copy can't go on; a new session has to start from the beginning of the log. `event` is
   * the one that can't be taken. It is missing if the server has another log now.
   */
  constructor(
    private readonly member: Membership,
    private readonly operator: string | undefined,
    private readonly onBroken: (why: string, event?: number) => void,
    /** The server does not take our token any more, and does not give us a new one. */
    private readonly onSignedOut: () => void,
    /** Replay every event since the first one, and compare the state after one of them with what the server has given before. */
    private readonly compareWith?: Given,
  ) {
    super();
    this.copy = new Replica(undefined, compareWith);
    this.isOperator = operator !== undefined;
    this.names.set(member.participant, member.name);
  }

  /** After so many seconds without a sign of life the server cancels our orders; 0: never; undefined: the server has not said it yet (D94). */
  cancelAfter: number | undefined;
  private timesSet = 0; // what a question for the log says about it is old if it was set in the meantime
  /** An error says why it did not work, and then nothing has changed as far as this page knows. */
  async setCancelAfter(seconds: number): Promise<Result<void>> {
    try {
      const body = JSON.stringify({ cancelAfter: seconds });
      const r = (await (await this.member.send((token) => fetch("api/alive", { method: "POST", headers: this.headers(token), body, signal: AbortSignal.timeout(15_000) }))).json()) as AliveReply | Problem;
      if ("error" in r) return err(r.error);
      this.timesSet++;
      this.cancelAfter = r.cancelAfter;
      this.changed();
      return ok(undefined);
    } catch {
      return err(UNREACHABLE);
    }
  }

  get name(): string {
    return this.member.name;
  }
  get hasPassword(): boolean {
    return this.member.hasPassword;
  }
  async setPassword(now: string | undefined, next: string): Promise<Result<void>> {
    const r = await this.member.setPassword(now, next).catch(() => err(UNREACHABLE));
    this.changed();
    return r;
  }
  /** Whoever can come back with his password leaves nothing in this browser. Without one the token is the only thing that proves the name, so it stays. */
  leaveBrowser(): void {
    if (this.hasPassword) store.forget(this.member.name);
  }

  /** What stands in the log for whoever is signed in here. */
  get me(): string {
    return this.member.participant;
  }
  override nameOf(participant: string): string | undefined {
    return this.names.get(participant);
  }
  protected override named(): Iterable<string> {
    return this.isOperator ? this.names.keys() : [];
  }
  /** Only the operator gets an answer to this. Without the names the page shows the pseudonyms, and everything else works. */
  private async askForNames(): Promise<void> {
    if (this.operator === undefined || this.asksForNames) return;
    this.asksForNames = true;
    try {
      const r = (await (await fetch("api/names", { headers: this.headers(this.member.current()), cache: "no-store" })).json()) as NamesReply | Problem;
      if ("traders" in r) for (const { participant, name } of r.traders) this.names.set(participant, name);
      this.changed();
    } catch {
      // the next newcomer is another chance
    } finally {
      this.asksForNames = false;
    }
  }

  current(): EngineState {
    return this.copy.current();
  }

  /** All events were replayed here, and the state that the server had given was the one that they give. */
  hasCompared(): boolean {
    return this.compareWith !== undefined && this.copy.position().after >= this.compareWith.seq;
  }

  /** The last event after which this copy had the same state hash as the server. */
  checked(): number {
    return this.copy.checked();
  }

  /** Follow the server's log until `signal` is aborted. If the connection is lost, try again and go on from the same event. */
  async follow(signal: AbortSignal): Promise<void> {
    let pause = 0;
    if (this.compareWith === undefined) await this.beginWithState(signal);
    void this.askForNames();
    while (!signal.aborted && !this.stopped) {
      try {
        // 0 is never right, because we are there: the first answer after a lost connection comes at once.
        const known = this.connection === "live" ? this.online : 0;
        // Not from the browser's cache: it would hold back the same request of a second window until the first one has
        // its answer.
        await this.member.renewInTime();
        const token = this.member.current();
        const timesSet = this.timesSet;
        const res = await fetch(`api/log?${this.where()}&online=${known}`, { headers: this.headers(token), signal, cache: "no-store" });
        const r = (await res.json()) as LogReply | Problem;
        if ("why" in r && r.why === "not signed in" && !(await this.member.renew(token))) return this.leave();
        if ("why" in r && r.why === "other log") return this.stop(r.error);
        if ("error" in r) throw new Error(r.error);
        pause = 0;
        if (!this.stopped) this.connection = "live";
        if (timesSet === this.timesSet) this.cancelAfter = r.cancelAfter ?? 0;
        this.take(r);
      } catch {
        if (signal.aborted) return;
        this.connection = "lost";
        this.changed();
        pause = Math.min(4_000, Math.max(500, pause * 2));
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  }

  /** If the market is old, ask for its state. Whatever goes wrong with that, the log from the first event on is always right. */
  private async beginWithState(signal: AbortSignal): Promise<void> {
    try {
      const status = (await (await fetch("api/status", { signal, cache: "no-store" })).json()) as StatusReply;
      if (!(status.last > MANY_EVENTS)) return;
      const res = await fetch("api/state", { headers: this.headers(this.member.current()), signal, cache: "no-store" });
      if (!res.ok) return;
      const start = decodeState(await res.json());
      if (!start.ok) return console.error(start.error);
      this.copy = new Replica(start.value);
      this.given = { seq: start.value.state.lastSeq, stateHash: stateHash(start.value.state) };
      this.hashIs(this.given.seq, this.given.stateHash);
      this.beginHere();
    } catch {
      // The next request says if the server can be reached.
    }
  }

  /** One ref for the command, however often it is sent (D59). What is sent when, and what an answer means: sender.ts (D60). */
  async send(command: EngineCommand): Promise<Result<HistoryEntry>> {
    if (this.onItsWay !== undefined) return err("Another command is still on its way.");
    const message = compose(bodyOf(command));
    const inLog = new Promise<number>((found) => (this.waitsFor = { ref: message.ref, found }));
    try {
      for (;;) {
        this.show(command, "sending");
        const post = (text: string, signal: AbortSignal) => this.post(text, signal);
        const outcome = await Promise.race([deliver({ message, post, inLog, onSilence: () => this.show(command, "asking again"), clock }), this.ended]);
        if (outcome === "ended") return err("The page had to load the market again. The event log shows if this got there.");
        if (outcome.kind === "logged") return this.entry(outcome.seq);
        if (outcome.kind === "refused") return err(outcome.error);
        const choice = new Promise<"again" | "leave">((choose) => this.show(command, "not confirmed", choose));
        const next = await Promise.race([inLog, choice, this.ended]); // the log can still bring it
        if (typeof next === "number") return this.entry(next);
        if (next !== "again") return err("Not confirmed. If it got there, or still gets there, the event log shows it.");
      }
    } finally {
      this.waitsFor = undefined;
      this.onItsWay = undefined;
      this.changed();
    }
  }

  private show(command: EngineCommand, state: OnItsWay["state"], choose: (what: "again" | "leave") => void = () => {}): void {
    this.onItsWay = { command, state, askAgain: () => choose("again"), leaveIt: () => choose("leave") };
    this.changed();
  }

  /** What the engine did with event `seq`. */
  private entry(seq: number): Result<HistoryEntry> {
    const entry = this.entryOf(seq);
    return entry === undefined ? err(`This is event ${seq}. The page is still catching up.`) : ok(entry);
  }

  /** Send the command once. Throws if there is no answer, or one that is not from the server, like the error page of a tunnel. */
  private async post(text: string, signal: AbortSignal): Promise<Answer> {
    const res = await this.member.send((token) => fetch(`api/orders?${this.where()}`, { method: "POST", headers: this.headers(token), body: text, signal }));
    const body = (await res.json()) as OrderReply | Problem;
    if ("lines" in body) this.take(body);
    return { status: res.status, body };
  }

  /** Make every other token of this name worthless. */
  async signOutElsewhere(): Promise<Result<void>> {
    return this.member.signOutElsewhere().catch(() => err(UNREACHABLE));
  }

  private leave(): void {
    this.stopped = true;
    this.connection = "stopped";
    this.end();
    this.onSignedOut();
    this.changed();
  }

  private where(): string {
    const { after, crc } = this.copy.position();
    return `after=${after}&crc=${crc}`;
  }

  private headers(token: string): Record<string, string> {
    return {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...(this.operator === undefined ? {} : { "x-operator": this.operator }),
    };
  }

  /** Apply what the server sent. */
  private take(r: LogReply): void {
    if (this.stopped) return;
    let isNew = r.online !== this.online; // has somebody come whose name the operator does not know yet?
    const done = this.copy.absorb(r, (event, outputs) => {
      const sender = this.sender(event);
      this.record(event, outputs, sender);
      isNew ||= looksLikePseudonym(sender) && !this.names.has(sender);
      // Nobody else can have this ref before our command is in the log, so the first event with it is ours.
      if (event.ref !== undefined && event.ref === this.waitsFor?.ref) this.waitsFor.found(event.seq);
    });
    this.online = r.online;
    this.behind = Math.max(0, r.last - this.copy.position().after);
    if (this.copy.checked() > this.hashedAt && r.check !== undefined) this.hashIs((this.hashedAt = this.copy.checked()), r.check.stateHash);
    if (!done.ok) this.stop(done.error, this.copy.position().after + 1);
    if (isNew) void this.askForNames();
    this.changed();
  }

  private stop(why: string, event?: number): void {
    this.stopped = true;
    this.connection = "stopped";
    this.end();
    this.onBroken(why, event);
  }

  /** Who sent a command. Cancels and amends do not say it, but only the owner of an order can send them. */
  private sender({ command }: SequencedEvent): string {
    if (isNewOrder(command) || command.type === "CancelAll") return command.participant;
    return "orderId" in command ? (this.current().book.ownerOf(command.orderId) ?? "") : "operator";
  }
}
