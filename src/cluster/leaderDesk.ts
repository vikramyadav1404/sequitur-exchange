// THE DESK OF THE LEADER (D84): from a request to its confirmation. A command gets its place here, goes into the journal, and its sender gets his
// answer when the entry is committed AND applied. Until then nobody else sees it.
//
// What is on its way is kept here and nowhere else. If this machine stops being the leader, all of it is forgotten, and every sender hears "not
// confirmed": the next leader may have the command or not. He sends it again with the same ref, and then it counts once (D59).

import { encodeEvent } from "../log/eventLog.js";
import type { Clock } from "../sequencer/sequencer.js";
import type { EngineCommand, ParticipantId, SeqNo, SequencedEvent } from "../domain/types.js";
import { HOUSE, LIMITS, type Ahead, type Answer, type Market } from "../server/market.js";
import type { AliveReply, JoinReply } from "../server/protocol.js";
import type { Member } from "./member.js";

/** So many entries can be on their way at once. A leader that has lost the others must not fill its disk. */
export const MOST_WAITING = 1_000;

type Done = (confirmed: boolean) => void;
type Waiting = { readonly i: number; readonly done: Done[] };
type Flying = { readonly seq: number; readonly command: EngineCommand };

export class LeaderDesk {
  private term = 0;
  private nextId = 0;
  private seq = 0;
  private waiting: Waiting[] = [];
  private readonly flying = new Map<string, Flying>();
  private readonly keeping = new Set<string>();
  /** The traders who get a new claim at this moment. */
  private readonly claiming = new Set<ParticipantId>();
  /** From the number of an event that is on its way to its entry, and to its place in `flying`. */
  private readonly places = new Map<number, { readonly i: number; readonly key: string }>();

  constructor(
    private readonly member: Member,
    private readonly market: Market,
    private readonly clock: Clock,
  ) {}

  /** `done` is called once: at once for a refusal, and otherwise when the command is confirmed, or when nobody knows. */
  submit(who: ParticipantId, body: unknown, operator: boolean, done: (a: Answer<number>) => void): void {
    const unable = this.unable();
    if (unable !== undefined) return done(unable);
    const ahead: Ahead = { nextId: this.nextId, find: (sender, ref) => this.flying.get(`${sender}/${ref}`) };
    const p = this.market.prepare(who, body, operator, ahead);
    if (!p.ok) return done(p);
    if ("known" in p.value) {
      const { known } = p.value;
      if (known <= this.market.last()) return done({ ok: true, value: known });
      return this.when(this.placeOf(known), (yes) => done(yes ? { ok: true, value: known } : UNKNOWN));
    }
    const { command, ref, sender, newId } = p.value;
    if (sender === who) this.keep(who);
    const seq = ++this.seq;
    const event: SequencedEvent = { seq: seq as SeqNo, ts: this.clock.now(), ...(ref === undefined ? {} : { ref }), command };
    const { i } = this.member.propose("event", encodeEvent(event), seq);
    if (newId) this.nextId++;
    const key = `${sender}/${ref}`;
    if (ref !== undefined) this.flying.set(key, { seq, command });
    this.places.set(seq, { i, key });
    this.when(i, (yes) => done(yes ? { ok: true, value: seq } : UNKNOWN));
  }

  /** Taking a name writes nothing: only the first command of a trader makes it his for good, and the claim goes into the journal then (D75). */
  join(name: unknown, token: unknown, mayBeNew = true): Answer<JoinReply> {
    return this.unable() ?? this.market.join(name, token, mayBeNew);
  }

  /** With a password a name is his for good at once, so he hears of it when every later leader will know it (D95). */
  register(name: unknown, password: string, done: (a: Answer<JoinReply>) => void): void {
    const taken = this.join(name, undefined);
    if (!taken.ok) return done(taken);
    this.revoke(taken.value.participant as ParticipantId, done, password);
  }

  /** `password`: the record of a new one, or null for none (D95). */
  revoke(who: ParticipantId, done: (a: Answer<JoinReply>) => void, password?: string | null): void {
    const unable = this.unable();
    if (unable !== undefined) return done(unable);
    const line = this.market.lineToRevoke(who, password);
    if (!line.ok) return done(line);
    const { trader } = line.value;
    // The next claim follows from the one that is there now. While one is on its way that is not known, and whoever is being put out could come back with
    // the second one.
    if (this.claiming.has(trader)) return done({ ok: false, why: "too fast", error: "another change of this name is on its way: try again in a moment" });
    this.claiming.add(trader);
    const { i } = this.member.propose("note", line.value.line);
    this.when(i, (yes) => {
      this.claiming.delete(trader);
      done(yes ? { ok: true, value: this.market.tokenFor(trader) } : UNKNOWN);
    });
  }

  /** After so many seconds without a sign of life his orders are cancelled (D94). It counts when every later leader knows it. */
  cancelAfter(who: ParticipantId, seconds: number, done: (a: Answer<AliveReply>) => void): void {
    const unable = this.unable();
    if (unable !== undefined) return done(unable);
    this.keep(who);
    const { i } = this.member.propose("note", this.market.lineToCancelAfter(who, seconds));
    this.when(i, (yes) => done(yes ? { ok: true, value: { cancelAfter: seconds } } : UNKNOWN));
  }

  /** His claim to the name goes into the journal before anything that is about him. */
  private keep(who: ParticipantId): void {
    if (this.keeping.has(who)) return;
    const line = this.market.lineToKeep(who);
    this.keeping.add(who);
    if (line !== undefined) this.member.propose("note", line);
  }

  /** How many entries wait for their confirmation. */
  unconfirmed(): number {
    return this.waiting.length;
  }

  /** To be called whenever the machine has done something: answers everybody about whom something is known now. */
  settle(): void {
    if (this.member.isLeader() && this.member.term() === this.term) {
      const to = this.member.appliedTo();
      while ((this.waiting[0]?.i ?? Infinity) <= to) (this.waiting.shift() as Waiting).done.forEach((d) => d(true));
      // What is in the market is found there.
      for (const [seq, { key }] of this.places) {
        if (seq > this.market.last()) break;
        this.places.delete(seq);
        if (this.flying.get(key)?.seq === seq) this.flying.delete(key);
      }
      return;
    }
    const all = this.waiting;
    this.forget();
    all.forEach(({ done }) => done.forEach((d) => d(false)));
  }

  private placeOf(seq: number): number {
    return (this.places.get(seq) as { i: number }).i;
  }

  private when(i: number, done: Done): void {
    const same = this.waiting.find((w) => w.i === i);
    if (same !== undefined) same.done.push(done);
    else this.waiting.push({ i, done: [done] });
  }

  private unable(): Answer<never> | undefined {
    this.settle();
    if (!this.member.isLeader()) return { ok: false, why: "no leader", error: "this machine is not the leader" };
    if (!this.member.isReady()) return { ok: false, why: "no leader", error: "the leader has just begun and can't confirm anything yet" };
    if (this.term !== this.member.term()) this.begin();
    if (this.waiting.length >= MOST_WAITING) return { ok: false, why: "full", error: "too many commands wait for their confirmation" };
    return undefined;
  }

  /** Everything of older terms is in the market now, so its numbers are the right ones to go on with. */
  private begin(): void {
    this.forget();
    this.term = this.member.term();
    this.nextId = this.market.nextId();
    this.seq = this.market.last();
  }
  private forget(): void {
    this.term = 0;
    this.waiting = [];
    this.flying.clear();
    this.keeping.clear();
    this.places.clear();
  }

  /** The first event of a new market: the limits for everybody. */
  openMarket(done: (a: Answer<number>) => void = () => {}): void {
    if (this.unable() === undefined && this.seq === 0) this.submit(HOUSE.maker, LIMITS, true, done);
  }
}

const UNKNOWN: Answer<never> = { ok: false, why: "not confirmed", error: "the command was written down but is not confirmed: send it again with the same ref" };
