// Machines of a cluster (D83) that a test moves by hand: real protocol, journal, market and engine, on disks in the memory, and no network.

import { LeaderDesk } from "../../src/cluster/leaderDesk.js";
import { MarketLedger } from "../../src/cluster/marketLedger.js";
import { Member, NODES, type AskEntries, type Entries, type LogPiece, type NodeNr, type Vote, type Who } from "../../src/cluster/member.js";
import type { ParticipantId } from "../../src/domain/types.js";
import type { Answer } from "../../src/server/market.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { ManualClock } from "./server.js";

export const M = "m";
let ids = 0;

export class Machine {
  fs = new MemoryFileSystem();
  ledger!: MarketLedger;
  member!: Member;
  desk!: LeaderDesk;
  /** The two others. */
  others: readonly Machine[] = [];
  readonly said: string[] = [];
  /** The same with everything that was said about it. */
  readonly lines: object[] = [];
  /** `isQuiet`: nobody wants to hear what it says. */
  constructor(readonly nr: NodeNr, readonly clock: ManualClock, private readonly keep: number | undefined, first = false, private readonly isQuiet = false) {
    this.start(first);
  }
  start(first = false): void {
    this.ledger = MarketLedger.open({ fs: this.fs, dir: M, clock: this.clock, makeKey: () => `key of ${this.nr}` });
    this.member = Member.open({ fs: this.fs, dir: M, ledger: this.ledger, node: this.nr, cluster: "test", makeId: () => `${this.nr}.${++ids}`, first, ...(this.isQuiet ? {} : { say: (what: string, more?: object) => void (this.said.push(what), this.lines.push({ what, ...more })) }), ...(this.keep === undefined ? {} : { keep: this.keep }) });
    this.desk = new LeaderDesk(this.member, this.ledger.market, this.clock);
  }
  /** A power cut, and a start after it. Then it asks both others what they know, as every machine does (D90). */
  restart(): void {
    this.fs.crash();
    this.start();
    this.hear(...this.others);
  }
  /** Its disk has burned, and an empty machine takes its place. */
  replace(): void {
    this.fs = new MemoryFileSystem();
    this.start();
  }
  who(): Who {
    return this.member.answer({ ...this.member.hello(), from: this.nr === 1 ? 2 : 1, term: 0, what: "who" }) as Who;
  }
  /** One question to `leader`, and its answer. */
  ask(leader: Machine): string {
    const q = this.member.ask() as AskEntries;
    let next = this.member.take(leader.member.answer(q) as Entries);
    for (let n = 0; next === "log" && n < 100; n++) next = this.member.take(leader.member.answer(this.member.askLog()) as LogPiece);
    this.desk.settle();
    leader.desk.settle();
    return next;
  }
  /** Until it has everything and the leader knows that. */
  follow(leader: Machine): void {
    for (let k = 0; k < 6; k++) this.ask(leader);
  }
  hear(...others: Machine[]): void {
    for (const o of others) this.member.takeWho(o.who());
  }
  /** Stand for election, and ask only these. */
  stand(...others: Machine[]): boolean {
    const q = this.member.standNow();
    return others.map((o) => this.member.takeVote(o.member.answer(q) as Vote)).some((won) => won);
  }
  /** What a sender hears; undefined as long as he hears nothing. */
  order(who: string, body: object, operator = false): { answer: Answer<number> | undefined } {
    const heard: { answer: Answer<number> | undefined } = { answer: undefined };
    this.clock.ms += 1_000;
    this.desk.submit(who as ParticipantId, body, operator, (a) => (heard.answer = a));
    return heard;
  }
  events(): string[] {
    return (this.fs.read(`${M}/log.ndjson`) as string).split("\n").slice(0, -1);
  }
}

/** Three machines at work: the first one leads in term 1, and the market has its first event. `keep`: for all of them, or for each one. */
export function three(keep?: number | readonly number[], isQuiet = false): [Machine, Machine, Machine] {
  const clock = new ManualClock();
  const all = NODES.map((nr) => new Machine(nr, clock, typeof keep === "object" ? keep[nr - 1] : keep, nr === 1, isQuiet)) as [Machine, Machine, Machine];
  const [one, two, last] = all;
  for (const m of all) m.others = all.filter((o) => o !== m);
  if (one.member.leadAlone([two.who(), last.who()]) !== undefined) throw new Error("the first start");
  two.hear(one, last);
  last.hear(one, two);
  for (const m of [two, last]) m.follow(one);
  one.desk.openMarket();
  for (const m of [two, last, two, last]) m.follow(one);
  return all;
}
