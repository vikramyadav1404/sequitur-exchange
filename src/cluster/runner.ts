// A MACHINE AT WORK (D83 to D85): carries the messages of `Member` through real connections, and answers the web server of this machine. Decisions about
// the history are made in member.ts; here are only the times: how long to wait, and when to ask again. Whatever goes wrong here can cost time, but no
// confirmed order.

import type { Server } from "node:https";
import type { ParticipantId } from "../domain/types.js";
import type { Clock } from "../sequencer/sequencer.js";
import { Absent, isTime, TICK_MS, TOLD_LATE_MS } from "../server/absent.js";
import { passwordAfter, type Desk, type Proof } from "../server/desk.js";
import { isRecord } from "../server/passwords.js";
import type { Answer } from "../server/market.js";
import type { AliveReply, ClusterFigures, ClusterStatus, JoinReply } from "../server/protocol.js";
import type { ClusterConfig, Who } from "./config.js";
import { LeaderDesk } from "./leaderDesk.js";
import { listenForPeers, PeerLinks } from "./link.js";
import type { MarketLedger } from "./marketLedger.js";
import { NODES, type AskEntries, type Entries, type LogPiece, type Member, type NodeNr, type Question, type Reply, type State, type Vote, type Who as WhoReply } from "./member.js";

/** So long a leader keeps a question that has no news for an answer. So a follower hears from it at least this often. */
const HOLD_MS = 1_000;
const ANSWER_MS = 5_000;
/** A leader that has not heard from anybody for so long takes no new orders: it could not confirm them. */
export const ALONE_MS = 3_000;
/** So long a sender waits for his confirmation. Then he hears that it is not known, and can ask again with the same ref. */
const CONFIRM_MS = 9_000;
const PAUSE_MS = 300;

export type RunnerOptions = {
  readonly config: ClusterConfig;
  readonly member: Member;
  readonly ledger: MarketLedger;
  readonly clock: Clock;
  /** The disk or this program has failed. The process has to end: what is on the disk is right, and the next start goes on from there. */
  readonly onError: (e: unknown) => void;
  readonly say: (what: string, more?: object) => void;
  /** The orders of a trader were cancelled, because nothing was heard from him (D94). */
  readonly onGone?: (who: ParticipantId, seq: number) => void;
};

/** What the operator's program hears when it has asked a machine to lead. */
export type LeadReply = { readonly leader: boolean; readonly ready: boolean; readonly why: readonly string[]; readonly state: State };
/** The same when it has said that the disk of a machine is the newest one (D90). `why`: why that does not help. */
export type TrustReply = { readonly why: string | undefined; readonly state: State };

export class Runner {
  readonly server: Server;
  private readonly links: PeerLinks;
  private readonly leaderDesk: LeaderDesk;
  private readonly me: NodeNr;
  private readonly heardFrom = new Map<NodeNr, number>();
  private readonly sleeping = new Set<() => void>();
  private readonly stop = new AbortController();
  private refusals = 0;
  /** The question to the leader that waits for its answer. */
  private asking: AbortController | undefined;
  private readonly absent: Absent;
  private ticking: NodeJS.Timeout | undefined;

  constructor(private readonly o: RunnerOptions) {
    this.me = o.config.me as NodeNr;
    this.links = new PeerLinks(o.config);
    this.leaderDesk = new LeaderDesk(o.member, o.ledger.market, o.clock);
    this.absent = new Absent(o.ledger.market, { onCancelled: o.onGone, later: TOLD_LATE_MS });
    this.server = listenForPeers(o.config, (from, path, body, gone) => this.answer(from, path, body, gone), (why) => {
      if (this.refusals++ === 0) o.say("refused a connection", { why });
    });
    setInterval(() => {
      if (this.refusals > 1) o.say("refused connections", { count: this.refusals });
      this.refusals = 0;
    }, 60_000).unref();
  }

  start(): void {
    const { host, port } = this.o.config.nodes[this.me];
    this.server.listen(port, host);
    void this.work().catch(this.o.onError);
    void this.findOut().catch(this.o.onError);
    this.ticking = setInterval(() => this.lookAfter(), TICK_MS);
  }
  close(): void {
    clearInterval(this.ticking);
    this.stop.abort();
    this.wake();
    this.server.close();
    this.server.closeAllConnections();
    this.links.close();
  }

  status(): ClusterStatus {
    const { role, leader, term } = this.o.member.state();
    return { machine: this.me, role, leader: leader ?? null, term };
  }

  /** Why this machine can't take orders now, neither itself nor by asking the leader; undefined if it can. */
  notReady(): string | undefined {
    const { member } = this.o;
    if (!member.isLeader()) return member.leaderNow() === undefined ? "no machine leads" : undefined;
    if (this.isAlone()) return "the leader can't reach any other machine";
    return member.isReady() ? undefined : "the leader has just begun";
  }
  figures(): ClusterFigures {
    const { role, leader, term, last, commit, others } = this.o.member.state();
    return { role, leader, term, entries: last.i, confirmed: commit, behind: others.map(({ node, has }) => ({ machine: node, entries: Math.max(0, last.i - has) })).sort((a, b) => a.machine - b.machine), waiting: this.leaderDesk.unconfirmed() };
  }

  // ---------- everything that changes something goes through here ----------

  private does<T>(work: (m: Member) => T): T {
    try {
      const before = this.o.member.isReady();
      const term = this.o.member.term();
      const sure = this.o.member.isSure();
      const result = work(this.o.member);
      if (!before && this.o.member.isReady()) {
        this.o.say("ready", { term: this.o.member.term() });
        this.leaderDesk.openMarket();
      }
      this.leaderDesk.settle();
      this.wake();
      // The one that it is asking is not the leader any more, and maybe it never answers. Or what this machine has counts from now on.
      if (this.o.member.term() !== term || this.o.member.isSure() !== sure) this.asking?.abort();
      return result;
    } catch (e) {
      this.o.onError(e);
      throw e;
    }
  }
  private wake(): void {
    for (const f of [...this.sleeping]) f();
  }
  /** Until something has changed, or this time is over. */
  private change(ms: number, gone?: AbortSignal): Promise<void> {
    return new Promise((done) => {
      const end = (): void => {
        clearTimeout(timer);
        this.sleeping.delete(end);
        gone?.removeEventListener("abort", end);
        done();
      };
      const timer = setTimeout(end, Math.max(0, ms));
      this.sleeping.add(end);
      gone?.addEventListener("abort", end);
    });
  }
  private pause(ms: number): Promise<void> {
    return new Promise((done) => setTimeout(done, ms));
  }

  // ---------- questions from the others ----------

  private async answer(from: Who, path: string, body: unknown, gone: AbortSignal): Promise<unknown> {
    if (path === "/state") return this.o.member.state();
    if (from === "operator") {
      if (path === "/lead") return this.lead((body as { alone?: unknown }).alone === true);
      if (path === "/trust") return { why: this.does((m) => m.trust()), state: this.o.member.state() } satisfies TrustReply;
      throw new Error("the operator can't ask for this");
    }
    if (path === "/member") {
      const q = body as Question;
      // The connection says who it is. Nobody can speak for another machine, not even one of the cluster.
      if (!isQuestion(q) || q.from !== from) throw new Error("this is not a question of this machine");
      return q.what === "entries" ? this.entries(q, gone) : this.does((m) => m.answer(q));
    }
    if (path === "/join") {
      const { name, token, mayBeNew } = body as { name: unknown; token: unknown; mayBeNew: unknown };
      return this.here().join(name, token, mayBeNew !== false); // an older version does not say it
    }
    if (path === "/register") {
      const { name, password } = body as { name: unknown; password: unknown };
      if (!isRecord(password)) throw new Error("this is not the record of a password");
      return this.here().register(name, password);
    }
    if (path === "/heard") {
      const heard = body as unknown;
      if (!Array.isArray(heard)) throw new Error("this is not a list of traders");
      for (const [who, ago] of heard as [ParticipantId, number][]) if (typeof who === "string" && ago >= 0) this.absent.heard(who, ago);
      return {};
    }
    if (!["/order", "/revoke", "/password", "/cancel-after"].includes(path)) throw new Error("there is nothing at this address");
    const { who, body: command, password, seconds, proof } = body as { who: ParticipantId; body: unknown; password: unknown; seconds: unknown; proof: Proof };
    const trader = this.o.ledger.market.who(String(proof.token));
    if (trader === undefined || (trader !== who && !proof.operator)) return { ok: false, why: "not signed in", error: "the leader does not accept this token" };
    if (path === "/order") return this.here().submit(who, command, proof);
    if (path === "/revoke") return this.here().revoke(who, proof);
    if (path === "/password") {
      if (!isRecord(password) || trader !== who) throw new Error("only a trader himself can set his password, and this is the record of one");
      return this.here().setPassword(who, password, proof);
    }
    if (!isTime(seconds)) throw new Error("this is not a time");
    return this.here().cancelAfter(who, seconds, proof);
  }

  /** The question itself is news: it says what the follower has. The answer can wait until there is something in it. */
  private async entries(q: AskEntries, gone: AbortSignal): Promise<Reply> {
    if (q.joined) this.heardFrom.set(q.from, performance.now());
    const until = performance.now() + HOLD_MS;
    for (;;) {
      const r = this.does((m) => m.answer(q)) as Entries;
      const left = until - performance.now();
      if (r.kind !== "entries" || r.lines.length > 0 || r.commit > q.commit || left <= 0 || gone.aborted || this.stop.signal.aborted) return r;
      while (!this.o.member.hasNews(q) && until > performance.now() && !gone.aborted && !this.stop.signal.aborted) await this.change(until - performance.now(), gone);
      if (gone.aborted) return r;
    }
  }

  // ---------- its own work ----------

  private async work(): Promise<void> {
    let next: "entries" | "log" = "entries";
    let lost = false;
    while (!this.stop.signal.aborted) {
      const { member } = this.o;
      if (member.isLeader()) {
        next = "entries";
        // An old leader does not know that it is old. Somebody who has heard of a newer term tells it.
        if (this.isAlone()) await this.whoIsThere();
        await this.pause(PAUSE_MS);
        continue;
      }
      if (member.quarantined() !== undefined) {
        await this.pause(5_000);
        continue;
      }
      const leader = member.leaderNow();
      const q = leader === undefined ? undefined : next === "log" ? member.askLog() : member.ask();
      if (leader === undefined || q === undefined) {
        next = "entries";
        await this.whoIsThere();
        if (member.leaderNow() === undefined) {
          if (!lost) this.o.say("no leader", { term: member.term() });
          lost = true;
          await this.pause(PAUSE_MS);
        }
        continue;
      }
      try {
        this.asking = new AbortController();
        const r = (await this.links.ask(leader, "/member", q, HOLD_MS + ANSWER_MS, AbortSignal.any([this.stop.signal, this.asking.signal]))) as Entries | LogPiece;
        if (r.from !== leader) throw new Error("this is not an answer of the leader");
        const then = this.does((m) => m.take(r));
        if (lost && then !== "lost") this.o.say("follows", { leader, term: member.term() });
        if (then !== "lost") lost = false;
        next = then === "log" ? "log" : "entries";
        if (then === "lost") await this.pause(PAUSE_MS);
      } catch (e) {
        if (this.stop.signal.aborted) return;
        next = "entries";
        if (this.asking?.signal.aborted === true) continue;
        this.o.say("the leader does not answer", { leader, why: (e as Error).message });
        member.lose();
        await this.pause(PAUSE_MS);
      }
    }
  }

  /** A machine that has started again asks both others, besides everything else that it does, until both have answered (D90). */
  private async findOut(): Promise<void> {
    const isDone = (): boolean => this.stop.signal.aborted || this.o.member.isSure() || this.o.member.quarantined() !== undefined;
    for (let n = 1; !isDone(); n++) {
      await this.whoIsThere();
      if (isDone()) return;
      if (n === 20) this.o.say("not sure", { waitsFor: this.o.member.state().waitsFor });
      await this.pause(PAUSE_MS);
    }
  }

  /** A request of this trader has come to this machine. */
  heard(who: ParticipantId): void {
    this.absent.heard(who);
  }
  /** Only a leader that can confirm something counts how long somebody is gone. The others tell it whom they have heard (D94). */
  private lookAfter(): void {
    const { member } = this.o;
    this.absent.tick(member.isLeader() && this.notReady() === undefined, (who, body) => this.here().submit(who, body, { token: undefined, operator: false }));
    const leader = member.leaderNow();
    if (!member.isLeader() && leader !== undefined) void this.absent.tell((heard) => this.links.ask(leader, "/heard", heard, 1_500, this.stop.signal));
  }

  private async whoIsThere(): Promise<void> {
    // One of them may be there and never answer, so this does not wait for him if the other one has said who leads.
    await soon(NODES.filter((n) => n !== this.me).map(async (n) => {
      const r = await this.links.ask(n, "/member", this.o.member.askWho(), 1_500, this.stop.signal).catch(() => undefined) as WhoReply | undefined;
      if (r !== undefined && r.from === n) this.does((m) => m.takeWho(r));
      return this.o.member.leaderNow() !== undefined;
    }));
  }

  /** Has the leader heard from another machine lately? */
  private isAlone(): boolean {
    const last = Math.max(0, ...this.heardFrom.values());
    return performance.now() - last > ALONE_MS;
  }

  // ---------- the operator ----------

  /** Stand for election: first ask if it can be won, and only then in earnest. */
  private async lead(alone: boolean): Promise<LeadReply> {
    const why: string[] = [];
    const end = (): LeadReply => ({ leader: this.o.member.isLeader(), ready: this.o.member.isReady(), why, state: this.o.member.state() });
    const others = NODES.filter((n) => n !== this.me);
    this.o.say("asked to lead", { alone });
    if (alone) {
      const all = await Promise.all(others.map((n) => this.links.ask(n, "/member", this.o.member.askWho(), ANSWER_MS).catch((e: Error) => void why.push(e.message))));
      const no = this.does((m) => m.leadAlone(all.filter((w) => w !== undefined) as WhoReply[]));
      if (no !== undefined) why.push(no);
    } else {
      const first = this.does((m) => m.stand());
      if (!first.ok) return why.push(first.error), end();
      // One vote is enough, so nobody waits for the other machine if it does not answer.
      const votes = (q: Question, take: (v: Vote) => boolean): Promise<boolean> =>
        soon(others.map(async (n) => {
          const v = (await this.links.ask(n, "/member", q, ANSWER_MS).catch((e: Error) => void why.push(e.message))) as Vote | undefined;
          if (v?.what !== "voted" || v.from !== n) return false;
          if (!v.yes) why.push(v.why);
          return take(v);
        }));
      if (!(await votes(first.value, (v) => v.yes))) return end();
      if (this.o.member.isLeader() || !this.o.member.stand().ok) return why.push("something has changed meanwhile; ask again"), end();
      const q = this.does((m) => m.standNow());
      await votes(q, (v) => this.does((m) => m.takeVote(v)));
    }
    if (this.o.member.isLeader()) for (const n of others) this.heardFrom.set(n, performance.now()); // they have just answered
    const until = performance.now() + ANSWER_MS;
    while (this.o.member.isLeader() && !this.o.member.isReady() && performance.now() < until) await this.change(until - performance.now());
    return end();
  }

  // ---------- the web server of this machine ----------

  /** The desk of the leader, if this machine is the leader. */
  private here(): Desk {
    const no = <T>(why: string): Answer<T> => ({ ok: false, why: "no leader", error: why });
    const late: Answer<never> = { ok: false, why: "not confirmed", error: "the command was written down but is not confirmed: send it again with the same ref" };
    const alone = (): boolean => this.o.member.isLeader() && this.isAlone();
    const waits = <T>(start: (done: (a: Answer<T>) => void) => void): Promise<Answer<T>> =>
      new Promise((done) => {
        const timer = setTimeout(() => done(late), CONFIRM_MS);
        this.does(() => start((a) => (clearTimeout(timer), done(a))));
      });
    const confirmed = async <T>(start: (done: (a: Answer<T>) => void) => void): Promise<Answer<T>> => (alone() ? no("the leader can't reach any other machine, so it can't confirm anything") : waits(start));
    return {
      submit: (who, body, { operator }) => confirmed((done) => this.leaderDesk.submit(who, body, operator, done)),
      join: async (name, token, mayBeNew) => this.does(() => this.leaderDesk.join(name, token, mayBeNew)),
      register: (name, password) => confirmed((done) => this.leaderDesk.register(name, password, done)),
      setPassword: (who, password) => confirmed((done) => this.leaderDesk.revoke(who, done, password)),
      revoke: (who, { token }) => confirmed((done) => this.leaderDesk.revoke(who, done, passwordAfter(this.o.ledger.market, who, token))),
      cancelAfter: (who, seconds) => confirmed((done) => this.leaderDesk.cancelAfter(who, seconds, done)),
    };
  }

  /** Any machine takes commands from its traders. If it is not the leader, it asks the leader for them. */
  readonly desk: Desk = {
    submit: async (who, body, proof) => {
      const a = await this.atLeader<number>("/order", { who, body, proof }, (d) => d.submit(who, body, proof));
      // The answer should bring the news with it, so it waits a little until this machine has the event, too.
      const until = performance.now() + 2_000;
      while (a.ok && this.o.ledger.last() < a.value && performance.now() < until) await this.change(until - performance.now());
      return a;
    },
    join: (name, token, mayBeNew) => this.atLeader<JoinReply>("/join", { name, token, mayBeNew }, (d) => d.join(name, token, mayBeNew)),
    register: (name, password) => this.atLeader<JoinReply>("/register", { name, password }, (d) => d.register(name, password)),
    setPassword: (who, password, proof) => this.atLeader<JoinReply>("/password", { who, password, proof }, (d) => d.setPassword(who, password, proof)),
    revoke: (who, proof) => this.atLeader<JoinReply>("/revoke", { who, proof }, (d) => d.revoke(who, proof)),
    cancelAfter: (who, seconds, proof) => this.atLeader<AliveReply>("/cancel-after", { who, seconds, proof }, (d) => d.cancelAfter(who, seconds, proof)),
  };

  private async atLeader<T>(path: string, body: object, here: (d: Desk) => Promise<Answer<T>>): Promise<Answer<T>> {
    if (this.o.member.isLeader()) return here(this.here());
    const leader = this.o.member.leaderNow();
    if (leader === undefined) return { ok: false, why: "no leader", error: "no machine leads now. The operator has to choose one" };
    try {
      return (await this.links.ask(leader, path, body, CONFIRM_MS + ANSWER_MS)) as Answer<T>;
    } catch {
      return { ok: false, why: "not confirmed", error: "the leader does not answer: send the command again with the same ref" };
    }
  }
}

/** True as soon as one of them is true, and false if none is. */
function soon(all: readonly Promise<boolean>[]): Promise<boolean> {
  return new Promise((done, fail) => {
    for (const p of all) p.then((yes) => yes && done(true), fail);
    Promise.all(all).then(() => done(false), fail);
  });
}

/** Does it have the shape of a question? The machines trust each other's keys, but a mistake in one of them must not break another one. */
function isQuestion(q: Question): boolean {
  const isNr = (x: unknown): boolean => Number.isSafeInteger(x) && (x as number) >= 0;
  const isPlace = (p: unknown): boolean => isNr(Object(p).i) && isNr(Object(p).t);
  if (typeof q !== "object" || q === null || !NODES.includes(q.from) || typeof q.id !== "string" || !isNr(q.term)) return false;
  switch (q.what) {
    case "who":
      return q.nr === undefined || typeof q.nr === "string";
    case "vote":
      return isPlace(q.last) && typeof q.pre === "boolean";
    case "entries":
      return typeof q.nr === "string" && isPlace(q.at) && isNr(q.commit) && typeof q.joined === "boolean";
    case "log":
      return typeof q.nr === "string" && isNr(q.after) && typeof q.line === "string";
    default:
      return false;
  }
}
