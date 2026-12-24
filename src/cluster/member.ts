// ONE OF THREE MACHINES (D83, D84). This is the protocol, and nothing else: no network, no clock, no chance. Whoever runs it (src/cluster/runner.ts
// with real connections, src/cluster/simulator.ts with simulated ones) carries the messages, in any order, twice or not at all.
//
// It is Raft (Ongaro and Ousterhout, 2014) with two differences:
// - NOBODY BECOMES LEADER BY HIMSELF. An operator asks a machine to stand for election (`stand`). So there are no timeouts here. The votes are the
//   ones of Raft, so whatever an operator does, or two of them at once, no committed entry gets lost and no term has two leaders.
// - FOLLOWERS ASK, the leader answers. "What comes behind entry N, which I have from term T?" also says: everything up to there is on my disk.
//
// The words, from an order to its confirmation:
//   received    the leader has it in its memory
//   persisted   it is in the journal of a machine, and fsync has returned
//   replicated  it is in the journal of another machine, too
//   committed   the leader knows that it is persisted on two machines of three, and so is an entry of its own term at or behind it. This is for ever
//   applied     it is in the log of the market of this machine, and the engine has seen it. Only committed entries are applied, so nobody sees others
//   confirmed   the sender got his answer. The leader gives it after it has applied the entry
//
// On the disk of every machine: `member.json` (which machine this is, the newest term that it knows, and whom it has voted for in it), the journal
// (src/cluster/journal.ts), and the market itself. NOT on the disk: whether it is the leader. After a restart nobody is.

import type { Result } from "../domain/types.js";
import { err, ok } from "../domain/types.js";
import { isRecord } from "../log/eventLog.js";
import { joinPath, writeWhole, type FileSystem } from "../storage/fs.js";
import { encodeEntry, follows, Journal, parseEntry, type Base, type Entry, type Kind, type Place } from "./journal.js";

export const MEMBER_NAME = "member.json";
export const NODES = [1, 2, 3] as const;
export type NodeNr = (typeof NODES)[number];
/** So many machines have to have an entry, and so many votes make a leader. Two groups of this size always have a machine in common. */
export const QUORUM = 2;

/** The market of this machine, as the protocol sees it. Everything that gets here is committed. */
export interface Ledger {
  /** The number of its last event. */
  last(): number;
  /** Event `seq`, as it is in the log. */
  line(seq: number): string;
  /** At most `n` events from `first` on. */
  lines(first: number, n: number): string[];
  /** The next event. It is durable when this returns. */
  apply(line: string): void;
  /** The next ones. All of them are durable when this returns, but not one after the other. */
  applyAll(lines: readonly string[]): void;
  /** A line for `names.key`. The same one can come again after a restart. */
  note(line: string): void;
  /** Everything that notes have made, for a new machine, and the other way round. */
  notes(): string;
  takeNotes(text: string): void;
  /** The newest state hash, and the one after event `seq` if it is still known. */
  check(): Check | undefined;
  checkAt(seq: number): Check | undefined;
}
export type Check = { readonly seq: number; readonly stateHash: string };

// ---------- messages ----------

export type Hello = { readonly from: NodeNr; readonly id: string; readonly term: number };
/** Vote for me in this term. `pre`: would you? Nothing changes by that. */
export type AskVote = Hello & { readonly what: "vote"; readonly last: Place; readonly pre: boolean };
export type Vote = Hello & { readonly what: "voted"; readonly pre: boolean; readonly yes: boolean; readonly why: string };
/** I have everything up to `at` on my disk, and it is from term `at.t`: what comes next? `nr` comes back with the answer. */
export type AskEntries = Hello & { readonly what: "entries"; readonly nr: string; readonly at: Place; readonly commit: number; readonly joined: boolean };
export type Entries = Hello & { readonly what: "next"; readonly nr: string } & (
    | { readonly kind: "no"; readonly why: string; readonly leader: NodeNr | undefined }
    /** We differ at `at`. Ask again from here. */
    | { readonly kind: "back"; readonly at: Place }
    /** That far back I have no journal any more: take the events from my log, up to this base, and then ask from there. */
    | { readonly kind: "base"; readonly base: Base }
    | { readonly kind: "entries"; readonly at: Place; readonly lines: readonly string[]; readonly commit: number; readonly whole: number; readonly check: Check | undefined }
  );
/** A piece of the log of a market: committed events, for a machine that does not have them. */
export type AskLog = Hello & { readonly what: "log"; readonly nr: string; readonly after: number; readonly line: string };
export type LogPiece = Hello & { readonly what: "piece"; readonly nr: string; readonly lines: readonly string[] | undefined; readonly base: Base; readonly notes: string; readonly check: Check | undefined };
export type AskWho = Hello & { readonly what: "who" };
export type Who = Hello & { readonly what: "is"; readonly state: State };
export type Question = AskVote | AskEntries | AskLog | AskWho;
export type Reply = Vote | Entries | LogPiece | Who;

/** What a machine says about itself. */
export type State = {
  readonly node: NodeNr;
  readonly id: string;
  readonly term: number;
  readonly role: "leader" | "follower" | "joining" | "quarantined";
  readonly leader: NodeNr | undefined;
  readonly last: Place;
  readonly commit: number;
  readonly events: number;
  readonly check: Check | undefined;
  readonly why: string | undefined; // why it is in quarantine
  /** Only the leader knows this: how far the others are. */
  readonly others: readonly { readonly node: NodeNr; readonly has: number; readonly joined: boolean }[];
};

/** What has to survive a power cut before anybody is told. */
type Saved = {
  readonly v: 1;
  readonly cluster: string;
  readonly node: NodeNr;
  /** A random name, made when the directory was empty. A machine that takes the place of another one is somebody else. */
  readonly id: string;
  readonly term: number;
  /** For whom this machine has voted in this term. "?": it may have, in an earlier life, so it does not vote in this term any more. */
  readonly vote: string | undefined;
  /** Does it have everything that a machine has to have before it counts? */
  readonly joined: boolean;
  readonly quarantine?: string;
};

/** What is in the directory of a machine does not fit together, or does not belong here. Nothing was changed. */
export class MemberError extends Error {}

export type MemberOptions = {
  readonly fs: FileSystem;
  readonly dir: string;
  readonly ledger: Ledger;
  readonly node: NodeNr;
  readonly cluster: string;
  readonly makeId: () => string;
  /** The first machine of a new cluster: it begins with the market that is in the directory, or with an empty one. */
  readonly first?: boolean;
  /** After so many applied entries the journal is made shorter, and so many of them stay for machines that are a little behind. */
  readonly keep?: number;
  /** For the operator's log. */
  readonly say?: (what: string, more?: object) => void;
};

/** The most characters of entries in one answer. */
const PIECE = 1 << 18;
const LOG_PIECE = 2_000;
export const KEEP = 4_096;

type Peer = { readonly id: string; has: number; joined: boolean; readonly whole: number };

export class Member {
  private role: "leader" | "candidate" | "follower" = "follower";
  private leader: NodeNr | undefined;
  private commit: number;
  private applied: number;
  private peers = new Map<NodeNr, Peer>();
  private beganAt = Infinity; // the entry with which this machine began its term as the leader
  /**
   * The question to a leader that has no answer yet. Every other answer is too old, or was never asked for. The number begins with something that
   * no other start of this machine has: an answer can also come from before a restart, or be for the machine that was here before (B38).
   */
  private asked = "";
  private questions = 0;
  private readonly boot: string;
  private asks: Place | undefined;
  /** What the others have said to an empty machine that wants to join: the terms that they know (rule `both` in docs/three-machines.md). */
  private heard = new Map<NodeNr, number>();
  /** For joining: the entry that the leader had when it first heard of this machine. */
  private whole: number | undefined;

  private constructor(
    private readonly o: MemberOptions,
    private saved: Saved,
    private journal: Journal,
  ) {
    this.boot = o.makeId();
    // Only committed entries are in the market, so what is there is committed. Notes behind its last event may come a second time.
    const events = o.ledger.last();
    let applied = journal.base().i;
    for (let i = applied + 1; i <= journal.last().i; i++) {
      const e = journal.entry(i) as Entry;
      if (e.kind === "event" && e.seq > events) break;
      if (e.kind === "event") applied = i;
    }
    this.applied = this.commit = applied;
  }

  /** Open the machine in this directory, or make a new one there. Throws, and changes nothing, if what is there does not fit together. */
  static open(o: MemberOptions): Member {
    const path = joinPath(o.dir, MEMBER_NAME);
    const text = o.fs.read(path);
    if (text === undefined) {
      if (Journal.open(o.fs, o.dir) !== undefined) throw new MemberError(`${path} is missing, but there is a journal next to it. This machine does not know any more what it has promised. Empty its directory: then it joins like a new one.`);
      const events = o.ledger.last();
      if (o.first !== true && events > 0) throw new MemberError(`${o.dir} has a market with ${events} events, but it never was in this cluster. Give the machine an empty directory, or begin the cluster with this market (--first).`);
      // The first machine begins behind an entry 1 that nobody can ask for, so the others get its market and its key for the names from the start.
      const journal = Journal.create(o.fs, o.dir, { i: o.first === true ? 1 : 0, t: 0, seq: events });
      const saved: Saved = { v: 1, cluster: o.cluster, node: o.node, id: o.makeId(), term: 0, vote: undefined, joined: o.first === true };
      const m = new Member(o, saved, journal);
      m.save(saved);
      return m;
    }
    if (o.first === true) throw new MemberError(`${path} exists: this machine is in a cluster already. --first is only for the very first start.`);
    const saved = parseSaved(text);
    if (saved === undefined) throw new MemberError(`${path} can't be read. This machine does not know any more what it has promised. Empty its directory: then it joins like a new one.`);
    if (saved.cluster !== o.cluster || saved.node !== o.node) throw new MemberError(`${o.dir} belongs to machine ${saved.node} of the cluster ${saved.cluster}, and not to machine ${o.node} of ${o.cluster}.`);
    const journal = Journal.open(o.fs, o.dir);
    if (journal === undefined) throw new MemberError(`the journal in ${o.dir} is missing. Empty the directory: then this machine joins like a new one.`);
    if (o.ledger.last() < journal.base().seq) throw new MemberError(`the market in ${o.dir} ends with event ${o.ledger.last()}, but the journal begins behind event ${journal.base().seq}: events are missing. Empty the directory: then this machine joins like a new one.`);
    const m = new Member(o, saved, journal);
    if (journal.cut > 0) o.say?.("cut", { characters: journal.cut, after: journal.last().i });
    m.compareWithMarket();
    return m;
  }

  /** An event that is in the journal and in the market has to be the same one in both. */
  private compareWithMarket(): void {
    for (let i = this.journal.base().i + 1; i <= this.applied; i++) {
      const e = this.journal.entry(i) as Entry;
      if (e.kind === "event" && this.o.ledger.line(e.seq) !== e.text) throw new MemberError(`event ${e.seq} is another one in the market of ${this.o.dir} than in its journal. Somebody has written to it who is not in the cluster. Empty the directory: then this machine joins like a new one.`);
    }
  }

  // ---------- what it knows ----------

  hello(): Hello {
    return { from: this.o.node, id: this.saved.id, term: this.saved.term };
  }
  state(): State {
    const { ledger, node } = this.o;
    const { id, term, quarantine, joined } = this.saved;
    const role = quarantine !== undefined ? "quarantined" : !joined ? "joining" : this.role === "leader" ? "leader" : "follower";
    const others = this.role === "leader" ? [...this.peers].map(([n, p]) => ({ node: n, has: p.has, joined: p.joined })) : [];
    return { node, id, term, role, leader: this.leader, last: this.journal.last(), commit: this.commit, events: ledger.last(), check: ledger.check(), why: quarantine, others };
  }
  isLeader(): boolean {
    return this.role === "leader";
  }
  /** Has the leader applied everything that was there before its term? Only then it knows all refs, ids and names, and may take orders. */
  isReady(): boolean {
    return this.role === "leader" && this.applied >= this.beganAt;
  }
  term(): number {
    return this.saved.term;
  }
  appliedTo(): number {
    return this.applied;
  }
  committedTo(): number {
    return this.commit;
  }
  lastEntry(): Place {
    return this.journal.last();
  }
  /** The term of an entry that is here. */
  termAt(i: number): number | undefined {
    return this.journal.term(i);
  }
  entryAt(i: number): Entry | undefined {
    return this.journal.entry(i);
  }
  /** The number of the last event that is in the journal, or before it. */
  lastEvent(): number {
    return this.journal.lastSeq();
  }
  /** What is only in its memory, as a text, for the search that compares situations (src/cluster/explore.ts). `nr`: a question that is on its way. */
  inside(nr: string): string {
    const { role, leader, commit, applied, peers, beganAt, asks, heard, whole, asked } = this;
    return JSON.stringify([role, leader, commit, applied, [...peers].sort(), beganAt, asks, [...heard].sort(), whole, asked === nr]);
  }
  leaderNow(): NodeNr | undefined {
    return this.leader;
  }
  quarantined(): string | undefined {
    return this.saved.quarantine;
  }
  /** The market has events that are not in the journal: it was taking them from another machine, and is not done. */
  private isCatchingUp(): boolean {
    return this.o.ledger.last() > this.journal.lastSeq();
  }

  // ---------- elections ----------

  /**
   * The operator wants this machine to be the leader. The first question changes nothing: a machine that can't win must not stop a leader that is
   * at work. Undefined if it may not stand at all.
   */
  stand(): Result<AskVote> {
    const why = this.mayNotCount() ?? (this.role === "leader" ? "this machine is the leader already" : undefined);
    if (why !== undefined) return err(why);
    return ok({ ...this.hello(), what: "vote", term: this.saved.term + 1, last: this.journal.last(), pre: true });
  }
  /** Somebody would vote for it: now in earnest. The new term and the own vote are on the disk before anybody is asked. */
  standNow(): AskVote {
    if (this.mayNotCount() !== undefined) throw new Error("this machine may not stand for election");
    this.save({ ...this.saved, term: this.saved.term + 1, vote: this.saved.id });
    this.role = "candidate";
    this.leader = undefined;
    return { ...this.hello(), what: "vote", last: this.journal.last(), pre: false };
  }
  /** One other vote is enough. True if this machine is the leader now. */
  takeVote(v: Vote): boolean {
    this.notice(v);
    if (v.pre || !v.yes || v.term !== this.saved.term || this.role !== "candidate") return false;
    this.lead();
    return true;
  }
  /**
   * For the very first start, and for the day when two machines have burned at once: both others say that they are new, so nobody can vote, and
   * nobody else can be a leader. What only the two others had is lost then, and only an operator can decide that. Undefined, or why it can't be.
   */
  leadAlone(others: readonly Who[]): string | undefined {
    const why = this.mayNotCount() ?? (this.role === "leader" ? "this machine is the leader already" : undefined);
    if (why !== undefined) return why;
    others.forEach((w) => this.notice(w));
    const isNew = NODES.filter((n) => n !== this.o.node).every((n) => others.some((w) => w.from === n && w.state.role === "joining"));
    if (!isNew) return "both others have to answer, and to say that they are new. If one of them is not, it can vote";
    this.standNow();
    this.lead();
    return undefined;
  }
  private lead(): void {
    this.role = "leader";
    this.leader = this.o.node;
    this.peers = new Map();
    // Entries of older terms are committed only together with one of this term (section 5.4.2 of the paper), and this is one.
    this.write("begin", String(this.o.node), 0);
    this.beganAt = this.journal.last().i;
    this.o.say?.("leader", { term: this.saved.term, entry: this.beganAt });
  }

  private vote(q: AskVote): Vote {
    const { last } = q;
    const mine = this.journal.last();
    const answer = (why: string): Vote => ({ ...this.hello(), what: "voted", pre: q.pre, yes: why === "", why });
    // A machine that is taking events from another one may vote: what it has promised is in its journal, and that is what counts here. If it did not
    // vote, a power cut at this moment could leave three machines of which none can lead (B42).
    const unable = this.mayNotVote();
    if (unable !== undefined) return answer(unable);
    const isOlder = last.t < mine.t || (last.t === mine.t && last.i < mine.i);
    const older = `machine ${this.o.node} has more: up to entry ${mine.i} of term ${mine.t}, and machine ${q.from} up to entry ${last.i} of term ${last.t}`;
    if (q.pre) return answer(q.term <= this.saved.term ? `machine ${this.o.node} knows term ${this.saved.term} already` : isOlder ? older : "");
    if (q.term < this.saved.term) return answer(`machine ${this.o.node} knows term ${this.saved.term} already`);
    const { vote } = this.saved; // `notice` has taken the term of the question
    if (isOlder) return answer(older);
    if (vote !== undefined && vote !== q.id) return answer(`machine ${this.o.node} has voted for somebody else in term ${this.saved.term}`);
    if (vote === undefined) this.save({ ...this.saved, vote: q.id });
    return answer("");
  }

  private mayNotCount(): string | undefined {
    return this.mayNotVote() ?? (this.isCatchingUp() ? `machine ${this.o.node} is taking events from another machine and is not done` : undefined);
  }
  private mayNotVote(): string | undefined {
    if (this.saved.quarantine !== undefined) return `machine ${this.o.node} is in quarantine: ${this.saved.quarantine}`;
    if (!this.saved.joined) return `machine ${this.o.node} is new and does not have everything yet`;
    return undefined;
  }

  // ---------- the leader ----------

  /** Write something down that shall become part of the market. It is persisted here when this returns, and that is all. */
  propose(kind: "event" | "note", text: string, seq = 0): Place {
    if (this.role !== "leader") throw new Error("only the leader writes new entries");
    return this.write(kind, text, seq);
  }
  private write(kind: Kind, text: string, seq: number): Place {
    const at = { i: this.journal.last().i + 1, t: this.saved.term };
    this.journal.append([{ ...at, kind, text, seq }]);
    return at;
  }
  /** Is there something that the sender of this question does not know? Otherwise the answer can wait. */
  hasNews(q: AskEntries): boolean {
    return this.role !== "leader" || q.at.i < this.journal.last().i || q.commit < this.commit;
  }

  private entries(q: AskEntries): Entries {
    const head = { ...this.hello(), what: "next", nr: q.nr } as const;
    if (this.saved.quarantine !== undefined || this.role !== "leader") return { ...head, kind: "no", why: `machine ${this.o.node} is not the leader`, leader: this.leader === this.o.node ? undefined : this.leader };
    if (q.term > this.saved.term) throw new Error("impossible: `notice` has taken the term");
    let p = this.peers.get(q.from);
    if (p === undefined || p.id !== q.id) this.peers.set(q.from, (p = { id: q.id, has: 0, joined: false, whole: this.journal.last().i }));
    const { at } = q;
    const base = this.journal.base();
    if (at.i < base.i || (at.i === base.i && at.t !== base.t)) return { ...head, kind: "base", base };
    if (this.journal.term(at.i) !== at.t) {
      // The last entry that could be the same: not behind his, and not from a newer term than his.
      let i = Math.min(at.i, this.journal.last().i);
      while (i > base.i && (i === at.i || (this.journal.term(i) as number) > at.t)) i--;
      return { ...head, kind: "back", at: { i, t: this.journal.term(i) as number } };
    }
    p.joined ||= q.joined;
    if (p.joined) p.has = Math.max(p.has, at.i);
    this.commitWhatTwoHave();
    if (this.role !== "leader") return { ...head, kind: "no", why: `machine ${this.o.node} is not the leader any more`, leader: undefined };
    const lines = this.journal.after(at.i, PIECE).map(encodeEntry);
    return { ...head, kind: "entries", at, lines, commit: this.commit, whole: p.whole, check: this.o.ledger.check() };
  }

  /** The leader has everything itself. An entry counts only if it is from its own term; the ones before it are committed with it. */
  private commitWhatTwoHave(): void {
    const has = [this.journal.last().i, ...[...this.peers.values()].map((p) => p.has)].sort((a, b) => b - a);
    const i = has[QUORUM - 1] ?? 0;
    if (i <= this.commit || this.journal.term(i) !== this.saved.term) return;
    this.commit = i;
    this.applyCommitted();
  }

  private log(q: AskLog): LogPiece {
    const { ledger } = this.o;
    // Somebody can be ahead of a new leader that has not applied everything yet. Then there is nothing to say against it now.
    const isPart = q.after === 0 || q.after > ledger.last() || ledger.line(q.after) === q.line;
    const base = this.journal.base();
    // Not beyond the base: what comes there is in the journal, with its terms.
    const lines = isPart ? ledger.lines(q.after + 1, Math.max(0, Math.min(LOG_PIECE, base.seq - q.after))) : [];
    return { ...this.hello(), what: "piece", nr: q.nr, lines: isPart ? lines : undefined, base, notes: ledger.notes(), check: ledger.check() };
  }

  // ---------- a follower ----------

  /** What this machine asks a leader next. Undefined if it may not follow anybody. */
  ask(): AskEntries | AskLog | undefined {
    if (this.role === "leader" || this.saved.quarantine !== undefined || !this.knowsBoth()) return undefined;
    this.asks ??= this.journal.last();
    return { ...this.hello(), what: "entries", nr: this.nextNr(), at: this.asks, commit: this.commit, joined: this.saved.joined };
  }
  private nextNr(): string {
    return (this.asked = `${this.boot}/${++this.questions}`);
  }
  /** After an answer "base": the next piece of the log. */
  askLog(): AskLog {
    const after = this.o.ledger.last();
    return { ...this.hello(), what: "log", nr: this.nextNr(), after, line: after === 0 ? "" : this.o.ledger.line(after) };
  }
  /** An empty machine does not know which promises the one before it has made. So it first hears from both others which terms there are. */
  private knowsBoth(): boolean {
    return this.saved.joined || this.heard.size === NODES.length - 1;
  }

  /**
   * An answer from a leader. Returns what to do now: ask again ("again"), take the log ("log"), or look for another leader ("lost").
   */
  take(r: Entries | LogPiece): "again" | "log" | "lost" | "ignored" {
    if (r.nr !== this.asked || this.role === "leader") {
      this.notice(r);
      return "ignored"; // late, twice, or the answer to a question from before a restart
    }
    const { asks } = this;
    this.notice(r); // a newer term makes this machine forget where it was, but this is the answer to just that (B40)
    this.asks = asks;
    this.asked = ""; // so a copy of it is ignored
    if (r.term < this.saved.term || this.saved.quarantine !== undefined || (r.what === "next" && r.kind === "no")) {
      this.leader = undefined;
      this.asks = undefined;
      return "lost";
    }
    this.leader = r.from;
    this.role = "follower"; // it may have been a candidate that did not win
    if (r.what === "piece") return this.takeLog(r);
    if (r.kind === "base") return this.goTo(r.base);
    if (r.kind === "back") return this.goBack(r.at);
    if (r.kind === "entries") return this.takeEntries(r);
    return "lost";
  }

  private takeEntries({ at, lines, commit, whole, check, from }: Extract<Entries, { kind: "entries" }>): "again" {
    if (this.journal.term(at.i) !== at.t) throw new Error("impossible: this machine has asked from there");
    const fresh: Entry[] = [];
    let last: Base = { ...at, seq: this.seqAt(at.i) };
    for (const line of lines) {
      const e = parseEntry(line);
      const why = e.ok ? follows(last, e.value) : e.error;
      if (!e.ok || why !== undefined) {
        // It was changed on the way, or the leader is broken. What came before it is good.
        this.o.say?.("bad entry", { from, behind: last.i, why });
        break;
      }
      last = { ...e.value, seq: e.value.kind === "event" ? e.value.seq : last.seq };
      fresh.push(e.value);
    }
    const known = fresh.findIndex((e) => this.journal.term(e.i) !== e.t);
    const news = known === -1 ? [] : fresh.slice(known);
    const [first] = news;
    if (first !== undefined && first.i <= this.journal.last().i) {
      if (first.i <= this.commit) return this.quarantine(`machine ${from} has another entry ${first.i} than the one that was committed here`);
      this.o.say?.("dropped", { from: first.i, to: this.journal.last().i, term: this.journal.last().t });
      this.journal.dropFrom(first.i);
    }
    this.journal.append(news);
    // Only what is known to be the same as at the leader. There may be more behind it, from an older term.
    this.asks = { i: last.i, t: last.t };
    this.commit = Math.max(this.commit, Math.min(commit, last.i));
    this.applyCommitted();
    if (check !== undefined) this.compare(check, from);
    if (!this.saved.joined && this.saved.quarantine === undefined && last.i >= (this.whole ??= whole)) {
      this.save({ ...this.saved, joined: true });
      this.o.say?.("joined", { entry: last.i });
    }
    return "again";
  }

  /** The leader says from where on we may be the same. */
  private goBack(at: Place): "again" {
    // What is committed is the same everywhere. So the place can't be before it, unless something is very wrong.
    if (at.i < this.commit || (this.asks?.i ?? 0) <= this.commit) return this.quarantine(`the leader has something else than what was committed here, from entry ${at.i + 1} on`);
    // The newest entry here that is not behind it, and not from a newer term.
    let i = Math.min(at.i, (this.asks as Place).i - 1);
    while (i > this.commit && (this.journal.term(i) as number) > at.t) i--;
    this.asks = { i, t: this.journal.term(i) as number };
    return "again";
  }

  /** The leader has no journal for that time any more. If we have its base, we can go on from there; otherwise its log has the events. */
  private goTo(base: Base): "again" | "log" {
    if (this.journal.term(base.i) === base.t && (this.asks?.i ?? 0) < base.i) {
      this.asks = { i: base.i, t: base.t };
      return "again";
    }
    return "log";
  }

  private takeLog({ lines, base, notes, from, check }: LogPiece): "again" | "log" {
    const { ledger } = this.o;
    if (lines === undefined) return this.quarantine(`the log of machine ${from} does not have event ${ledger.last()} of this machine, or it has another one there`);
    // A changed one is noticed by its checksum. What comes before it is good.
    const bad = lines.findIndex((line, k) => !isRecord(line, ledger.last() + 1 + k));
    ledger.applyAll(bad === -1 ? lines : lines.slice(0, bad));
    if (bad !== -1) {
      this.o.say?.("bad event", { from, behind: ledger.last() });
      return "log";
    }
    if (check !== undefined) this.compare(check, from);
    if (this.saved.quarantine !== undefined) return "again";
    if (ledger.last() < base.seq) return "log";
    // Everything up to the base is here now. What is in the old journal is older than that. The new one takes its place in one step.
    // (If this journal begins later than his, there is nothing in his that is missing here.)
    if (base.i > this.journal.last().i || (base.i >= this.journal.base().i && this.journal.term(base.i) !== base.t)) {
      if (base.i <= this.commit) return this.quarantine(`machine ${from} begins its journal in another history than the one that was committed here`);
      ledger.takeNotes(notes);
      this.journal = Journal.create(this.o.fs, this.o.dir, base);
      this.commit = this.applied = base.i;
      this.o.say?.("log taken", { from, events: ledger.last(), entry: base.i });
    }
    this.asks = undefined;
    return "again";
  }

  /** The leader does not answer. */
  lose(): void {
    if (this.role !== "leader") this.leader = undefined;
  }

  // ---------- both ----------

  /** Answer a question. Whatever this machine promises with it is on its disk before. */
  answer(q: Question): Reply {
    // A question before an election is about a term that does not exist yet.
    if (!(q.what === "vote" && q.pre)) this.notice(q);
    switch (q.what) {
      case "vote":
        return this.vote(q);
      case "entries":
        return this.entries(q);
      case "log":
        return this.log(q);
      case "who":
        return { ...this.hello(), what: "is", state: this.state() };
    }
  }

  /** What another machine has said about itself. An empty machine needs this from both others. */
  takeWho(r: Who): void {
    this.notice(r);
    if (!this.saved.joined) this.heard.set(r.from, r.term);
    if (r.state.role === "leader" && r.term === this.saved.term && this.role !== "leader") this.leader = r.from;
  }

  /** Every message has the newest term that its sender knows. Whoever hears of a newer one is not the leader any more. That is the fence. */
  private notice({ term, from }: Hello): void {
    if (term <= this.saved.term) return;
    // An empty machine may have voted in its earlier life, in every term that existed then.
    this.save({ ...this.saved, term, vote: this.saved.joined ? undefined : "?" });
    if (this.role !== "follower") this.o.say?.("not leader any more", { term, from });
    this.role = "follower";
    this.leader = undefined;
    this.peers = new Map();
    this.beganAt = Infinity;
    this.whole = undefined;
    this.asks = undefined;
    this.asked = "";
  }

  private applyCommitted(): void {
    const { ledger } = this.o;
    while (this.applied < this.commit) {
      const e = this.journal.entry(this.applied + 1) as Entry;
      if (e.kind === "note") ledger.note(e.text);
      if (e.kind === "event" && e.seq > ledger.last()) ledger.apply(e.text);
      else if (e.kind === "event" && ledger.line(e.seq) !== e.text) return void this.quarantine(`event ${e.seq} is another one in the market than the committed one`);
      this.applied = e.i;
    }
    const { keep = KEEP } = this.o;
    if (this.applied - this.journal.base().i >= 2 * keep) this.journal = this.journal.shortened(this.applied - keep);
  }

  private seqAt(i: number): number {
    for (let k = i; k > this.journal.base().i; k--) {
      const e = this.journal.entry(k) as Entry;
      if (e.kind === "event") return e.seq;
    }
    return this.journal.base().seq;
  }

  /** The same events have to give the same state. */
  private compare(theirs: Check, from: NodeNr): void {
    const mine = this.o.ledger.checkAt(theirs.seq);
    if (mine !== undefined && mine.stateHash !== theirs.stateHash) this.quarantine(`after event ${theirs.seq} its state hash is ${mine.stateHash}, and the one of machine ${from} is ${theirs.stateHash}`);
  }

  /** From now on it does not count, does not follow and does not lead, also after a restart. Somebody has to find out what has happened. */
  private quarantine(why: string): "again" {
    this.o.say?.("quarantine", { why });
    this.save({ ...this.saved, quarantine: why });
    this.role = "follower";
    this.leader = undefined;
    return "again";
  }

  private save(saved: Saved): void {
    const { fs, dir } = this.o;
    writeWhole(fs, dir, MEMBER_NAME, (tmp) => {
      fs.create(tmp);
      fs.append(tmp, `${JSON.stringify(saved)}\n`);
    });
    this.saved = saved;
  }
}

function parseSaved(text: string): Saved | undefined {
  try {
    const s = JSON.parse(text) as Saved;
    const isGood = s.v === 1 && typeof s.cluster === "string" && NODES.includes(s.node) && typeof s.id === "string" && Number.isSafeInteger(s.term) && s.term >= 0 && typeof s.joined === "boolean";
    return isGood ? s : undefined;
  } catch {
    return undefined;
  }
}
