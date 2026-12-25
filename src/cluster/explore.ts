// EVERYTHING THAT CAN HAPPEN, WITH THE REAL CODE (D86). src/machines tries every order of things in a model. This does the same with `Member` and
// `Journal` themselves: from a cluster at work it goes step by step into every situation that there is within the bounds. The simulator
// (src/cluster/simulator.ts) goes much further, but only along single paths, and mistakes that need a long and exact story are hard to meet there.
//
// To keep the number of situations small, a question and its answer are one step, except for one message at a time that is slow: it can arrive
// any time later, more than once, or never. The market is a list of texts here. What the network, the engine and the names do is not looked at.

import { createHash } from "node:crypto";
import { encodeEvent } from "../log/eventLog.js";
import type { SequencedEvent } from "../domain/types.js";
import type { Place } from "./journal.js";
import { isBefore, Member, NODES, type Entries, type Ledger, type LogPiece, type NodeNr, type Question, type Reply, type Vote, type Who } from "./member.js";
import { MemoryFileSystem } from "../storage/fs.js";

export type Bounds = {
  readonly orders: number;
  readonly terms: number;
  readonly burnt: number; // one after the other: the next one burns only when the new machine has everything
  readonly restarts: number;
  readonly late: number; // slow messages, one at a time
  readonly old?: number; // machines that come back with an old copy of their disk, one after the other (D90)
};
export type Exploration = { readonly found: { readonly broken: string; readonly story: readonly string[] } | undefined; readonly situations: number; readonly steps: number; readonly depth: number };

const DIR = "m";

/** A market that is a list of lines in a file. */
class Lines implements Ledger {
  constructor(private readonly fs: MemoryFileSystem) {
    if (fs.read(`${DIR}/log`) === undefined) {
      fs.create(`${DIR}/log`);
      fs.fsyncDir(DIR);
    }
  }
  private all(): string[] {
    return (this.fs.read(`${DIR}/log`) as string).split("\n").slice(0, -1);
  }
  last(): number {
    return this.all().length;
  }
  line(seq: number): string {
    return this.all()[seq - 1] as string;
  }
  lines(first: number, n: number): string[] {
    return this.all().slice(first - 1, first - 1 + n);
  }
  apply(line: string): void {
    this.fs.append(`${DIR}/log`, `${line}\n`);
    this.fs.fsync(`${DIR}/log`);
  }
  applyAll(lines: readonly string[]): void {
    for (const line of lines) this.apply(line);
  }
  note(): void {}
  notes(): string {
    return "";
  }
  takeNotes(): void {}
  check(): undefined {}
  checkAt(): undefined {}
}

type Slow = { readonly from: NodeNr; readonly to: NodeNr; readonly question?: Question; readonly reply?: Reply };
type World = {
  readonly disks: MemoryFileSystem[];
  /** The one copy that somebody has made, of the directory of one machine. */
  copy: { readonly nr: NodeNr; readonly disk: MemoryFileSystem } | undefined;
  /** What a machine with an old disk had before. As long as it has less, no other disk may get lost: the promise is about one of them. */
  forgot: (Place & { readonly nr: NodeNr }) | undefined;
  readonly members: Member[];
  readonly lives: number[];
  readonly starts: number[];
  slow: Slow | undefined;
  /** Every entry that somebody has known to be committed, and the term in which it became that. Entry 1 comes first. */
  readonly committed: { readonly text: string; readonly in: number }[];
  readonly leaders: Map<number, string>;
  sent: number;
  burnt: number;
  restarts: number;
  late: number;
  old: number;
};
type Step = { readonly text: string; readonly does: (w: World) => void };

/** `tamper`: for planted mistakes. */
export function explore(max: Bounds, most = Infinity, tamper: (m: Member) => void = () => {}): Exploration {
  const first = begin(tamper);
  const seen = new Set([key(first)]);
  // How it came to a situation is a chain of texts. Only the situations of the last level are kept themselves.
  type Way = { readonly before: Way | undefined; readonly text: string };
  let level: { readonly w: World; readonly way: Way | undefined }[] = [{ w: first, way: undefined }];
  let steps = 0;
  for (let depth = 0; ; depth++) {
    const deeper: typeof level = [];
    for (const at of level) {
      for (const { text, does } of possible(at.w, max, tamper)) {
        const w = copyOf(at.w);
        steps++;
        let broken: string | undefined;
        try {
          does(w);
          broken = wrong(w);
        } catch (e) {
          broken = (e as Error).message;
        }
        if (broken !== undefined) return { found: { broken, story: storyOf(at.way, text) }, situations: seen.size, steps, depth: depth + 1 };
        const k = key(w);
        if (seen.has(k)) continue;
        seen.add(k);
        deeper.push({ w, way: { before: at.way, text } });
      }
      if (seen.size > most) return { found: undefined, situations: seen.size, steps, depth };
    }
    if (deeper.length === 0) return { found: undefined, situations: seen.size, steps, depth };
    level = deeper;
  }
  function storyOf(way: Way | undefined, last: string): string[] {
    const story = [last];
    for (let a = way; a !== undefined; a = a.before) story.unshift(a.text);
    return story;
  }
}

// ---------- the start: machine 1 leads in term 1, and all have its first entry ----------

function open(w: World, nr: NodeNr, first: boolean, tamper: (m: Member) => void): void {
  const k = nr - 1;
  const names = [`${nr}.${w.lives[k]}`, `s${(w.starts[k] as number)}`];
  w.starts[k] = (w.starts[k] as number) + 1;
  const fs = w.disks[k] as MemoryFileSystem;
  const isNew = fs.read(`${DIR}/member.json`) === undefined;
  if (!isNew) names.shift();
  const m = Member.open({ fs, dir: DIR, ledger: new Lines(fs), node: nr, cluster: "all", first, keep: 1_000, makeId: () => names.shift() ?? `${nr}.${w.lives[k]}/${w.starts[k]}` });
  tamper(m);
  w.members[k] = m;
}

function begin(tamper: (m: Member) => void): World {
  const w: World = { disks: NODES.map(() => new MemoryFileSystem()), copy: undefined, forgot: undefined, old: 0, members: [], lives: [0, 0, 0], starts: [0, 0, 0], slow: undefined, committed: [], leaders: new Map([[1, "1.0"]]), sent: 0, burnt: 0, restarts: 0, late: 0 };
  for (const nr of NODES) open(w, nr, nr === 1, tamper);
  const [one, two, three] = w.members as [Member, Member, Member];
  const who = (m: Member) => m.answer({ ...one.hello(), what: "who" }) as Extract<Reply, { what: "is" }>;
  one.leadAlone([who(two), who(three)]);
  for (const [m, o] of [[two, three], [three, two]] as const) {
    m.takeWho(who(one));
    m.takeWho(who(o));
  }
  for (let k = 0; k < 4; k++) for (const m of [two, three]) talk(m, one);
  note(w);
  return w;
}

/** One question of a follower and its answer. */
function talk(h: Member, m: Member): void {
  const q = h.ask();
  if (q === undefined) return;
  const next = h.take(m.answer(q) as Entries);
  if (next === "log") h.take(m.answer(h.askLog()) as LogPiece);
}

// ---------- what can happen ----------

const name = (m: Member): string => `machine ${m.state().node}`;

function* possible(w: World, max: Bounds, tamper: (m: Member) => void): Generator<Step> {
  const at = (x: World, nr: NodeNr): Member => x.members[nr - 1] as Member;
  const one = w.slow === undefined && w.late < max.late;
  for (const nr of NODES) {
    const m = at(w, nr);
    const s = m.state();
    if (s.role === "leader" && w.sent < max.orders) yield { text: `order ${w.sent + 1} comes to ${name(m)} (leader of term ${s.term})`, does: (x) => order(x, at(x, nr)) };
    if (["leader", "follower"].includes(s.role) && s.less === undefined && s.term < max.terms) {
      yield { text: `${name(m)} stands for election in term ${s.term + 1}, and nobody hears it`, does: (x) => void at(x, nr).standNow() };
      for (const v of others(nr)) {
        const [text, vote] = [`${name(m)} stands for election in term ${s.term + 1} and asks machine ${v}`, (x: World) => at(x, v).answer(at(x, nr).standNow()) as Vote] as const;
        yield { text, does: (x) => elected(x, at(x, nr), vote(x)) };
        if (one) yield { text: `${text}; the answer is slow`, does: (x) => slowly(x, { from: v, to: nr, reply: vote(x) }) };
        if (one) yield { text: `${text}; the question is slow`, does: (x) => slowly(x, { from: nr, to: v, question: at(x, nr).standNow() }) };
      }
    }
    for (const o of others(nr)) {
      if (s.role === "unsure" && s.waitsFor?.includes(o)) yield { text: `${name(m)} has started again, and asks machine ${o} what it knows`, does: (x) => at(x, nr).takeWho(at(x, o).answer(at(x, nr).askWho()) as Who) };
      if (s.role === "joining") yield { text: `the new ${name(m)} asks machine ${o} which term it knows`, does: (x) => at(x, nr).takeWho(at(x, o).answer({ ...at(x, nr).hello(), what: "who" }) as Extract<Reply, { what: "is" }>) };
      const l = at(w, o).state();
      if (l.role !== "leader" || s.role === "leader") continue;
      yield { text: `${name(m)} asks machine ${o} (leader of term ${l.term}) for more`, does: (x) => talk(at(x, nr), at(x, o)) };
      if (!one) continue;
      yield { text: `${name(m)} asks machine ${o} (leader of term ${l.term}) for more; the answer is slow`, does: (x) => {
        const q = at(x, nr).ask();
        if (q !== undefined) slowly(x, { from: o, to: nr, reply: at(x, o).answer(q) });
      } };
      yield { text: `${name(m)} asks machine ${o} (leader of term ${l.term}) for more; the question is slow`, does: (x) => {
        const q = at(x, nr).ask();
        if (q !== undefined) slowly(x, { from: nr, to: o, question: q });
      } };
    }
    if (w.restarts < max.restarts) yield { text: `${name(m)} loses its power and starts again`, does: (x) => {
      x.restarts++;
      (x.disks[nr - 1] as MemoryFileSystem).crash();
      open(x, nr, false, tamper);
    } };
    if (w.old < (max.old ?? 0) && w.copy === undefined) yield { text: `somebody copies the directory of ${name(m)}`, does: (x) => void (x.copy = { nr, disk: (x.disks[nr - 1] as MemoryFileSystem).copy() }) };
    if (w.old < (max.old ?? 0) && w.copy?.nr === nr && allWhole(w)) yield { text: `the old copy takes the place of the directory of ${name(m)}, and it starts again`, does: (x) => {
      x.old++;
      x.forgot = { ...at(x, nr).lastEntry(), nr };
      x.disks[nr - 1] = (x.copy as { disk: MemoryFileSystem }).disk;
      x.copy = undefined;
      open(x, nr, false, tamper);
    } };
    if (w.burnt < max.burnt && w.forgot === undefined && w.members.every((o) => o.state().role !== "joining")) yield { text: `${name(m)} burns, and an empty machine takes its place`, does: (x) => {
      x.burnt++;
      x.lives[nr - 1] = (x.lives[nr - 1] as number) + 1;
      x.disks[nr - 1] = new MemoryFileSystem();
      open(x, nr, false, tamper);
    } };
  }
  const { slow } = w;
  if (slow === undefined) return;
  yield { text: "the slow message gets lost", does: (x) => void (x.slow = undefined) };
  yield { text: `the slow message from machine ${slow.from} arrives at machine ${slow.to}, and may come once more`, does: (x) => {
    const [to, from] = [at(x, slow.to), at(x, slow.from)];
    const answer = slow.question === undefined ? slow.reply : to.answer(slow.question);
    const who = slow.question === undefined ? to : from;
    if (answer?.what === "voted") elected(x, who, answer);
    else if (answer?.what === "next") who.take(answer);
  } };
}
const others = (nr: NodeNr): NodeNr[] => NODES.filter((n) => n !== nr);
const allWhole = (w: World): boolean => w.forgot === undefined && w.members.every((m) => ["leader", "follower"].includes(m.state().role));

function order(w: World, m: Member): void {
  const seq = m.lastEvent() + 1;
  m.propose("event", encodeEvent({ seq, ts: 0, command: { type: "Cancel", orderId: ++w.sent } } as unknown as SequencedEvent), seq);
}
function slowly(w: World, slow: Slow): void {
  w.slow = JSON.parse(JSON.stringify(slow)) as Slow;
  w.late++;
}
function elected(w: World, m: Member, v: Vote): void {
  if (!m.takeVote(v)) return;
  const { term, id } = m.hello();
  const other = w.leaders.get(term);
  if (other !== undefined) throw new Error(`term ${term} has two leaders: ${other} and ${id}`);
  w.leaders.set(term, id);
}

// ---------- what has to be true ----------

const entryAt = (m: Member, i: number): string => {
  const e = m.entryAt(i);
  return e === undefined ? "nothing" : `${e.kind} ${e.text} of term ${e.t}`;
};

/** What the machines know to be committed. */
function note(w: World): string | undefined {
  for (const m of w.members) {
    for (let i = 2; i <= m.committedTo(); i++) {
      const known = w.committed[i - 2];
      const mine = entryAt(m, i);
      if (known === undefined) w.committed.push({ text: mine, in: m.term() });
      else if (known.text !== mine) return `entry ${i} was committed as ${known.text}, and on ${name(m)} it is ${mine}`;
    }
  }
  return undefined;
}

function wrong(w: World): string | undefined {
  const differs = note(w);
  if (differs !== undefined) return differs;
  const old = w.forgot === undefined ? undefined : (w.members[w.forgot.nr - 1] as Member);
  if (old?.isSure() === true && !isBefore(old.lastEntry(), w.forgot as Place)) w.forgot = undefined;
  for (const m of w.members) {
    const s = m.state();
    if (s.why !== undefined) return `${name(m)} is in quarantine: ${s.why}`;
    if (s.role !== "leader") continue;
    for (const [k, c] of w.committed.entries()) {
      if (c.in > s.term || entryAt(m, k + 2) === c.text) continue;
      return `entry ${k + 2} was committed as ${c.text}, but ${name(m)}, the leader of term ${s.term}, has ${entryAt(m, k + 2)} there`;
    }
  }
  return undefined;
}

// ---------- copies and comparisons ----------

/** The whole object with everything in it. Functions are shared, so nothing that changes may be in them. */
function copyOf<T>(x: T, known = new Map<unknown, unknown>()): T {
  if (typeof x !== "object" || x === null) return x;
  const there = known.get(x);
  if (there !== undefined) return there as T;
  if (x instanceof Map) {
    const m = new Map();
    known.set(x, m);
    for (const [k, v] of x) m.set(k, copyOf(v, known));
    return m as T;
  }
  const o = (Array.isArray(x) ? [] : Object.create(Object.getPrototypeOf(x))) as Record<string, unknown>;
  known.set(x, o);
  for (const k of Object.keys(x)) o[k] = copyOf((x as Record<string, unknown>)[k], known);
  return o as T;
}

/** The same text for the same situation. The numbers of questions only matter if the slow message still has an answer to the last one. */
function key(w: World): string {
  const nr = w.slow?.reply?.what === "next" ? w.slow.reply.nr : w.slow?.question?.what === "entries" ? w.slow.question.nr : "";
  const slow = w.slow === undefined ? "" : JSON.stringify(w.slow, (k, v: unknown) => (k === "nr" ? "" : v));
  const text = [
    ...w.members.map((m, k) => `${m.inside(nr)}|${w.disks[k]?.read(`${DIR}/member.json`)}|${w.disks[k]?.read(`${DIR}/journal.ndjson`)}`),
    slow, JSON.stringify(w.committed), [...w.leaders].join(), w.sent, w.burnt, w.restarts, w.late, w.old, JSON.stringify(w.forgot),
    w.copy === undefined ? "" : `${w.copy.nr}|${w.copy.disk.read(`${DIR}/member.json`)}|${w.copy.disk.read(`${DIR}/journal.ndjson`)}`,
  ].join("\n");
  return createHash("sha256").update(text).digest("base64").slice(0, 24);
}
