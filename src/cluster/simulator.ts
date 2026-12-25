// THREE MACHINES IN ONE PROCESS (D86), for tests: the real protocol, journal, market and engine, each machine on a simulated disk of its own, and a
// network that loses, doubles, delays and mixes up messages. Everything that happens is drawn from one seed, so every run can be repeated.
//
// After every step it compares what the machines have with what they have promised:
//   same       the markets of all machines are the same, as far as they go
//   stays      what was confirmed to somebody is there, at the same place, in the market of every leader of this term or a later one
//   two disks  what is confirmed is on two disks at that moment, so that a fire can take one of them
//   once       no command is in the market twice, however often it was sent
//   one        no term has two leaders
//   forward    as long as a machine runs, what it knows to be committed never becomes less
//   state      the same events give the same state hash
// And in the end, when nothing is broken any more, everything goes on: all commands are confirmed, and all machines have the same.

import { crc32 } from "../log/crc32.js";
import { stateHash } from "../replay/replay.js";
import { JOURNAL_NAME, type Place } from "./journal.js";
import { LeaderDesk } from "./leaderDesk.js";
import { MarketLedger } from "./marketLedger.js";
import { isBefore, Member, NODES, type NodeNr, type Question, type Reply, type Who } from "./member.js";
import { Rand } from "../sim/rand.js";
import { SimFileSystem } from "../sim/simFs.js";
import { LOG_NAME } from "../storage/recovery.js";
import type { OrderId, ParticipantId } from "../domain/types.js";
import type { Answer } from "../server/market.js";

const DIR = "m";

/** A disk that can be full, and that can lose a sector in the middle of what was not durable yet when the power went. */
class Disk extends SimFileSystem {
  full = false;
  override append(path: string, data: string, at?: number): void {
    if (this.full) {
      super.append(path, data.slice(0, data.length >> 1), at); // as much as there was room for
      throw new Error("ENOSPC: no space left on device");
    }
    super.append(path, data, at);
  }
  /** `holes`: a whole sector of it can read as zeros. */
  loseUnsynced(rand: Rand, holes: boolean): void {
    const kept = new Map<string, number>();
    this.crash((path, n) => {
      const k = rand.int(0, n);
      kept.set(path, k);
      return k;
    });
    for (const [path, k] of kept) {
      const { length } = this.read(path) ?? "";
      if (!holes || k === 0 || !rand.chance(50)) continue;
      const from = Math.ceil((length - k) / 512) * 512;
      for (let at = from; at < Math.min(length, from + 512); at++) this.corrupt(path, at, "\0");
    }
  }
}

type Machine = {
  readonly nr: NodeNr;
  disk: Disk;
  /** Somebody has copied its directory once, while it was at work. */
  copy: Disk | undefined;
  /** The most that any disk in this place ever had. */
  most: Place;
  /** It has an old copy instead of its own disk. Until it has heard from the others and has as much again as was here once, no other disk may get lost. */
  forgot: Place | undefined;
  ledger: MarketLedger | undefined; // undefined: it is off
  member: Member | undefined;
  desk: LeaderDesk | undefined;
  /** What it does next as a follower. */
  next: "entries" | "log";
  /** The highest commit since its last start. */
  commit: number;
  refused: string | undefined; // why it did not start
  damaged: boolean; // and nobody has noticed it yet
  wasDamaged: boolean; // this disk: a start that finds nothing can still be followed by one that does
  ran: number; // how many times it was started
};
type Message = { readonly from: NodeNr; readonly to: NodeNr; readonly question?: Question; readonly reply?: Reply; readonly due: number };
type Command = { readonly who: ParticipantId; readonly body: object; readonly operator?: true };
type Order = Command & { readonly ref: string; seq: number | undefined; term: number };

export type ClusterOptions = {
  readonly seed: number;
  readonly steps?: number;
  /** Which kinds of trouble there are. Default: all of them. */
  readonly trouble?: Partial<Record<Trouble, number>>;
  readonly log?: (line: string) => void;
  /** For planted mistakes: changes a machine after it was opened. */
  readonly tamper?: (m: Member) => void;
};
export const TROUBLES = { crash: 3, power: 1, burn: 1, cut: 3, lose: 8, twice: 5, slow: 12, damage: 1, full: 1, fsync: 2, change: 2, coup: 3, garble: 2, old: 2 } as const;
export type Trouble = keyof typeof TROUBLES;

export type ClusterRun = {
  readonly seed: number;
  readonly broken: string | undefined;
  readonly events: number;
  readonly confirmed: number;
  readonly happened: Readonly<Record<string, number>>;
};

class Broken extends Error {}
/** An old disk, and before it was whole again another machine that does not start any more: nobody promises anything about two at once. */
class TwoAtOnce extends Error {}

export class ClusterSim {
  private readonly rand: Rand;
  private readonly machines: Machine[];
  private readonly burnt: Disk[] = [];
  private messages: Message[] = [];
  private now = 1_000;
  /** Pairs that can't reach each other, as "12". */
  private cuts = new Set<string>();
  /** The market as it is: the longest one that any machine has ever had. */
  private readonly truth: string[] = [];
  private readonly refs = new Set<string>();
  /** Orders that are in the log, but that the engine has refused, because the market was halted. */
  private readonly neverIn = new Set<number>();
  private readonly checked = new Map<NodeNr, number>();
  private readonly hashes = new Map<number, string>();
  private readonly leaders = new Map<number, string>();
  private readonly orders: Order[] = [];
  private confirmed = 0;
  private readonly happened: Record<string, number> = {};
  private readonly weights: Record<Trouble, number>;
  private elections = new Map<NodeNr, { term: number; pre: boolean }>();
  private calm = false;

  constructor(private readonly o: ClusterOptions) {
    this.rand = new Rand(o.seed);
    // Every run has less of some kinds of trouble, more of others, and none of a few. With all of it all the time hardly anything would ever get done.
    const drawn = Object.entries(TROUBLES).map(([kind, weight]) => [kind, weight * this.rand.pick([0, 0, 1, 1, 3])]);
    this.weights = { ...(Object.fromEntries(drawn) as Record<Trouble, number>), ...o.trouble };
    this.machines = NODES.map((nr) => ({ nr, disk: new Disk(), copy: undefined, most: { i: 0, t: 0 }, forgot: undefined, ledger: undefined, member: undefined, desk: undefined, next: "entries", commit: 0, refused: undefined, damaged: false, wasDamaged: false, ran: 0 }));
  }

  run(): ClusterRun {
    let broken: string | undefined;
    try {
      this.begin();
      for (let k = 0; k < (this.o.steps ?? 400); k++) this.step();
      this.calmDown();
    } catch (e) {
      if (e instanceof TwoAtOnce) this.count("two disks at once");
      else if (e instanceof Broken) broken = e.message;
      else throw e;
    }
    return { seed: this.o.seed, broken, events: this.truth.length, confirmed: this.confirmed, happened: this.happened };
  }

  // ---------- the machines ----------

  private begin(): void {
    for (const m of this.machines) this.start(m, m.nr === 1);
    this.settleDown(() => this.machines.every((m) => m.member?.state().role !== "joining"), "the first start", () => {
      const [first] = this.machines as [Machine, ...Machine[]];
      if (first.member?.term() === 0) {
        const others = this.machines.slice(1).map((m) => (m.member as Member).answer({ ...(first.member as Member).hello(), what: "who" }) as Who);
        const why = first.member.leadAlone(copy(others));
        if (why !== undefined) throw new Error(why);
      }
    });
  }

  private start(m: Machine, first = false): void {
    try {
      const ledger = MarketLedger.open({ fs: m.disk, dir: DIR, clock: { now: () => this.now }, makeKey: () => `key${m.nr}`, snapshotEvery: 10, random: (below) => this.rand.int(1, Math.min(below - 1, 1_000_000)) });
      const member = Member.open({
        fs: m.disk, dir: DIR, ledger, node: m.nr, cluster: "sim", first, keep: 8,
        makeId: () => `${m.nr}.${this.rand.int(1, 1_000_000)}`,
        say: (what, more) => (this.count(what), this.tell(`machine ${m.nr}: ${what} ${JSON.stringify(more ?? {})}`)),
      });
      this.o.tamper?.(member);
      Object.assign(m, { ledger, member, desk: new LeaderDesk(member, ledger.market, { now: () => this.now }), next: "entries", commit: 0, refused: undefined, damaged: false, ran: m.ran + 1 });
      this.checked.set(m.nr, 0);
    } catch (e) {
      this.stop(m);
      if (this.isDiskTrouble(m, e)) return;
      m.refused = (e as Error).message;
      this.count("does not start");
      this.tell(`machine ${m.nr} does not start: ${m.refused}`);
      if (this.machines.some((o) => o !== m && o.forgot !== undefined)) throw new TwoAtOnce();
    }
  }
  private isDiskTrouble(m: Machine, e: unknown): boolean {
    return m.disk.takeFailure() || /ENOSPC/.test((e as Error).message);
  }
  private stop(m: Machine): void {
    Object.assign(m, { ledger: undefined, member: undefined, desk: undefined });
    this.elections.delete(m.nr);
  }
  private isOn = (m: Machine): boolean => m.member !== undefined;

  /** Something that a machine does. If its disk fails, it stops at once, like the server does (D49). */
  private does(m: Machine, work: (member: Member) => void): void {
    if (m.member === undefined) return;
    try {
      work(m.member);
      m.desk?.settle();
    } catch (e) {
      if (!this.isDiskTrouble(m, e)) throw e instanceof Broken || e instanceof TwoAtOnce ? e : new Broken(`machine ${m.nr}: ${(e as Error).stack}`);
      this.count("stopped by its disk");
      this.tell(`machine ${m.nr} stops: ${(e as Error).message}`);
      this.stop(m);
      m.disk.loseUnsynced(this.rand, true);
      return;
    }
    this.look(m);
  }

  // ---------- one step ----------

  private step(): void {
    this.now += this.rand.int(1, 20);
    const w = this.weights;
    this.rand.weighted<() => void>([
      [110, () => this.deliver()],
      [35, () => this.follow(this.rand.pick(this.machines))],
      [20, () => this.sendOrder()],
      [w.change, () => this.changeLeader()],
      [w.coup, () => this.coup()],
      [w.crash, () => this.powerOff(this.rand.pick(this.machines))],
      [w.power, () => this.machines.forEach((m) => this.powerOff(m))],
      [14, () => this.powerOn(this.rand.pick(this.machines))],
      [w.cut, () => this.cut()],
      [6, () => this.heal()],
      [w.burn, () => this.burn()],
      [w.damage, () => this.damage()],
      [w.old * 2, () => this.copyDisk()],
      [w.old, () => this.putBack()],
      [w.old + w.burn === 0 ? 0 : 5, () => this.trust()],
      [w.full, () => this.fill()],
      [w.fsync, () => this.rand.pick(this.machines).disk.failFsync(this.rand.int(1, 6))],
    ])();
  }

  private powerOff(m: Machine): void {
    if (!this.isOn(m)) return;
    this.count("power off");
    this.tell(`machine ${m.nr} loses its power`);
    this.stop(m);
    m.disk.loseUnsynced(this.rand, true);
  }
  private powerOn(m: Machine): void {
    if (this.isOn(m)) return;
    if (m.disk.full && this.rand.chance(60)) {
      m.disk.full = false;
      this.tell(`machine ${m.nr} has room on its disk again`);
    }
    if (m.refused !== undefined) return this.replace(m); // the operator puts an empty one in its place
    this.count("power on");
    this.start(m);
  }
  private replace(m: Machine): void {
    if (!this.canLose(m)) return;
    this.count("replaced");
    this.tell(`an empty machine takes the place of machine ${m.nr}`);
    this.burnt.push(m.disk);
    this.stop(m);
    m.disk = new Disk();
    m.damaged = m.wasDamaged = false;
    m.refused = undefined;
    this.start(m);
  }
  /** One after the other: the promise is about one disk, so the two others have to be whole. */
  private canLose(m: Machine): boolean {
    return this.machines.every((o) => o === m || (o.refused === undefined && !o.damaged && this.isWhole(o)));
  }
  private isWhole(m: Machine): boolean {
    if (m.forgot !== undefined) return false;
    if (m.member === undefined) return /"joined":true/.test(m.disk.read(`${DIR}/member.json`) ?? "") && !/"quarantine"/.test(m.disk.read(`${DIR}/member.json`) ?? "");
    return ["leader", "follower", "unsure"].includes(m.member.state().role);
  }
  private copyDisk(): void {
    const m = this.rand.pick(this.machines);
    if (!this.isOn(m) || m.disk.full) return;
    this.count("copied");
    m.copy = copyOf(m.disk);
    m.copy.crash(); // what is durable at this moment
  }
  /** An old copy takes the place of the directory. That is a disk that is lost, so the two others have to be whole (D90). */
  private putBack(): void {
    const m = this.rand.pick(this.machines);
    if (m.copy === undefined || m.member === undefined || !this.canLose(m) || this.machines.some((o) => o !== m && o.wasDamaged)) return;
    this.count("old disk");
    this.tell(`somebody stops machine ${m.nr} and puts an old copy of its directory back`);
    m.forgot = m.most;
    this.burnt.push(m.disk);
    this.stop(m);
    m.disk = copyOf(m.copy);
    this.start(m);
  }
  /**
   * What the guide says about a machine that waits for another one which is gone: an empty one is in its place, or nobody has what it has heard of.
   * The operator knows that he has put no old copy back.
   */
  private trust(): void {
    const isGone = this.machines.some((m) => m.member?.state().role === "joining");
    const has = (p: Place): boolean => this.machines.some((m) => m.member !== undefined && !isBefore(m.member.lastEntry(), p));
    for (const m of this.machines) {
      const s = m.member?.state();
      if (m.forgot !== undefined || s === undefined || !((s.role === "unsure" && isGone) || (s.less !== undefined && !has(s.less) && this.machines.every((o) => this.isOn(o))))) continue;
      this.does(m, (member) => void member.trust());
    }
  }
  private burn(): void {
    const m = this.rand.pick(this.machines);
    if (!this.canLose(m)) return;
    this.count("burnt");
    this.replace(m);
  }
  /** Something in the files of a machine that is off changes. It has to notice that, or what it does has to be right all the same. */
  private damage(): void {
    const m = this.rand.pick(this.machines);
    if (this.isOn(m) || m.refused !== undefined || !this.canLose(m)) return;
    const path = `${DIR}/${this.rand.pick([JOURNAL_NAME, LOG_NAME])}`;
    const text = m.disk.read(path) ?? "";
    if (text === "") return;
    const at = this.rand.int(0, text.length - 1);
    this.count("damaged");
    m.damaged = m.wasDamaged = true;
    this.tell(`machine ${m.nr}: byte ${at} of ${path} changes`);
    m.disk.corrupt(path, at, String.fromCharCode(text.charCodeAt(at) ^ (1 << this.rand.int(0, 6))));
    this.start(m);
  }
  private fill(): void {
    const m = this.rand.pick(this.machines);
    this.count("disk full");
    this.tell(`the disk of machine ${m.nr} is full`);
    m.disk.full = true;
  }

  // ---------- the network ----------

  private cut(): void {
    const [a, b] = this.rand.pick([[1, 2], [1, 3], [2, 3]] as const);
    this.cuts.add(`${a}${b}`);
    if (this.rand.chance(50)) this.cuts.add(this.rand.pick(["12", "13", "23"].filter((c) => c !== `${a}${b}`)));
    this.count("network cut");
    this.tell(`no way between ${[...this.cuts].join(" and ")}`);
  }
  private heal(): void {
    if (this.cuts.size > 0) this.tell("the network is whole again");
    this.cuts.clear();
  }
  private reaches(a: NodeNr, b: NodeNr): boolean {
    return !this.cuts.has(`${Math.min(a, b)}${Math.max(a, b)}`);
  }
  private send(m: Omit<Message, "due">): void {
    const { lose, twice, slow } = this.weights;
    const copies = this.calm ? 1 : this.rand.chance(lose) ? 0 : this.rand.chance(twice) ? 2 : 1;
    if (copies === 0) this.count("message lost");
    if (copies === 2) this.count("message doubled");
    for (let k = 0; k < copies; k++) {
      const late = !this.calm && this.rand.chance(slow) ? this.rand.int(50, 600) : 0;
      if (late > 0) this.count("message late");
      this.messages.push({ ...copy(m), due: this.now + late });
    }
  }
  private deliver(): void {
    const due = this.messages.filter((m) => m.due <= this.now);
    if (due.length === 0) return;
    const m = this.calm ? (due[0] as Message) : this.rand.pick(due);
    this.messages.splice(this.messages.indexOf(m), 1);
    if (!this.reaches(m.from, m.to)) return this.count("message lost");
    this.arrive(!this.calm && this.rand.chance(this.weights.garble) ? this.garbled(m) : m);
  }
  /** TLS would notice this. The checksums of the entries have to notice it as well. */
  private garbled(m: Message): Message {
    const lines = m.reply?.what === "next" && m.reply.kind === "entries" ? m.reply.lines : m.reply?.what === "piece" ? m.reply.lines : undefined;
    if (lines === undefined || lines.length === 0) return m;
    const k = this.rand.int(0, lines.length - 1);
    const line = lines[k] as string;
    const at = this.rand.int(0, line.length - 1);
    const other = line.slice(0, at) + String.fromCharCode(line.charCodeAt(at) ^ (1 << this.rand.int(0, 6))) + line.slice(at + 1);
    this.count("entry garbled");
    return { ...m, reply: { ...m.reply, lines: lines.map((l, i) => (i === k ? other : l)) } as Reply };
  }
  private arrive({ from, to, question, reply }: Message): void {
    const m = this.of(to);
    this.does(m, (member) => {
      if (question !== undefined) {
        const answer = member.answer(question);
        this.send({ from: to, to: from, reply: answer });
      }
      if (reply === undefined) return;
      if (reply.what === "is") return member.takeWho(reply);
      if (reply.what === "voted") return this.voted(m, member, reply);
      const next = member.take(reply);
      if (next === "log" || next === "again") {
        m.next = next === "log" ? "log" : "entries";
        if (this.rand.chance(this.calm ? 100 : 80)) this.askNext(m, member);
      } else if (next === "lost") m.next = "entries";
    });
  }
  private of(nr: NodeNr): Machine {
    return this.machines[nr - 1] as Machine;
  }

  /** What a follower does from time to time: ask the leader, or find out who that is. */
  private follow(m: Machine): void {
    this.does(m, (member) => this.askNext(m, member));
  }
  private askNext(m: Machine, member: Member): void {
    if (member.quarantined() !== undefined) return;
    const leader = member.leaderNow();
    if (!member.isSure()) for (const o of NODES) if (o !== m.nr) this.send({ from: m.nr, to: o, question: member.askWho() });
    const q = leader === undefined || leader === m.nr ? undefined : m.next === "log" ? member.askLog() : member.ask();
    if (q !== undefined && this.rand.chance(this.calm ? 100 : 90)) return this.send({ from: m.nr, to: leader as NodeNr, question: q });
    for (const o of NODES) if (o !== m.nr) this.send({ from: m.nr, to: o, question: member.askWho() });
  }

  // ---------- the operator ----------

  private changeLeader(m = this.rand.pick(this.machines)): void {
    this.does(m, (member) => {
      const q = member.stand();
      if (!q.ok) return;
      this.count("asked to lead");
      this.tell(`the operator asks machine ${m.nr} to lead`);
      this.elections.set(m.nr, { term: q.value.term, pre: true });
      for (const o of NODES) if (o !== m.nr) this.send({ from: m.nr, to: o, question: q.value });
    });
  }
  /** The leader can't reach anybody any more and does not know it, and the operator asks another machine to lead. */
  private coup(): void {
    const old = this.machines.find((m) => m.member?.isLeader() === true);
    if (old === undefined) return;
    this.count("leader cut off");
    this.cuts = new Set(["12", "13", "23"].filter((c) => c.includes(String(old.nr))));
    this.tell(`machine ${old.nr}, the leader, can't reach the others`);
    this.changeLeader(this.rand.pick(this.machines.filter((m) => m !== old)));
  }
  private voted(m: Machine, member: Member, v: Extract<Reply, { what: "voted" }>): void {
    const e = this.elections.get(m.nr);
    if (v.pre) {
      if (!v.yes || e?.pre !== true || !member.stand().ok) return;
      const q = member.standNow();
      this.elections.set(m.nr, { term: q.term, pre: false });
      for (const o of NODES) if (o !== m.nr) this.send({ from: m.nr, to: o, question: q });
      return;
    }
    if (!member.takeVote(v)) return;
    this.count("elected");
    const id = `${m.nr}/${member.hello().id}`;
    const other = this.leaders.get(member.term());
    if (other !== undefined) throw new Broken(`one: term ${member.term()} has two leaders, ${other} and ${id}`);
    this.leaders.set(member.term(), id);
  }

  // ---------- the traders ----------

  private sendOrder(): void {
    const old = this.orders.filter((o) => o.seq === undefined);
    const isNew = old.length === 0 || this.rand.chance(60);
    if (isNew) this.orders.push({ ref: `r${this.orders.length}`, ...(this.stopOrGoOn() ?? this.change() ?? { who: this.rand.pick(["Asha", "Ravi", "Mei"]) as ParticipantId, body: this.command() }), seq: undefined, term: 0 });
    this.submit(isNew ? (this.orders.at(-1) as Order) : this.rand.pick(old));
  }
  /** In every fifth run now and then: the market is halted for a while, or somebody cancels all orders (D88). */
  private stopOrGoOn(): Command | undefined {
    if (this.o.seed % 5 !== 0 || !this.rand.chance(15)) return undefined;
    const placed = this.orders.filter((o) => o.seq !== undefined && "side" in o.body); // the operator can only name somebody who has sent something
    const who = placed.length === 0 ? undefined : this.rand.pick(placed).who;
    const boss = { who: "Boss" as ParticipantId, operator: true as const };
    return this.rand.weighted<Command>([
      [3, { ...boss, body: { type: "Halt" } }],
      [4, { ...boss, body: { type: "Resume" } }],
      [2, { ...boss, body: { type: "OperatorCancel", everybody: true } }],
      ...(who === undefined ? [] : [[2, { ...boss, body: { type: "OperatorCancel", participant: who } }], [3, { who, body: { type: "CancelAll" } }]] as [number, Command][]),
    ]);
  }
  /** In every second run now and then: one of the confirmed orders is changed, by its whole quantity (D87), or cancelled. It may be filled or gone by now. */
  private change(): Command | undefined {
    if (this.o.seed % 2 !== 0 || !this.rand.chance(25)) return undefined;
    const placed = this.orders.filter((o) => o.seq !== undefined && "side" in o.body);
    if (placed.length === 0) return undefined;
    const { who, seq } = this.rand.pick(placed.slice(-12));
    const orderId = Number(/"orderId":(\d+)/.exec(this.truth[(seq as number) - 1] as string)?.[1]);
    if (this.neverIn.has(orderId)) return undefined;
    return { who, body: this.rand.chance(20) ? { type: "Cancel", orderId } : { type: "Amend", orderId, newTotalQty: this.rand.int(1, 12), ...(this.rand.chance(30) ? { newPrice: this.rand.int(98, 102) } : {}) } };
  }
  private command(): object {
    const side = this.rand.pick(["Buy", "Sell"]);
    const [price, qty] = [this.rand.int(98, 102), this.rand.int(1, 9)];
    return this.rand.weighted([
      [8, { type: "NewLimit", side, price, qty }],
      [2, { type: "NewIOC", side, price, qty }],
      [1, { type: "NewMarket", side, qty }],
    ]);
  }
  /** To every machine that thinks that it is the leader; an old one does not know that it is not. */
  private submit(o: Order): void {
    const leaders = this.machines.filter((m) => m.member?.isLeader() === true);
    if (leaders.length > 1) this.count("two think that they lead");
    if (leaders.length === 0) return;
    const m = this.rand.pick(leaders);
    this.does(m, () => {
      m.desk?.openMarket();
      m.desk?.submit(o.who, { ...o.body, ref: o.ref }, o.operator === true, (a) => this.answered(o, a, m));
    });
  }
  private answered(o: Order, a: Answer<number>, m: Machine): void {
    if (!a.ok) {
      if (!["no leader", "not confirmed", "full", "too fast"].includes(a.why)) throw new Broken(`${o.ref} was refused: ${a.error}`);
      return;
    }
    if (o.seq !== undefined && o.seq !== a.value) throw new Broken(`once: ${o.ref} was confirmed as event ${o.seq}, and now as event ${a.value}`);
    if (o.seq !== undefined) return;
    o.seq = a.value;
    o.term = (m.member as Member).term();
    this.confirmed++;
    this.tell(`machine ${m.nr} confirms ${o.ref} as event ${a.value}`);
    const has = [...this.machines.map((x) => x.disk), ...this.burnt].filter((d) => {
      const after = d.copy() as Disk;
      after.crash();
      return [JOURNAL_NAME, LOG_NAME].some((name) => after.read(`${DIR}/${name}`)?.includes(`"ref":"${o.ref}"`));
    }).length;
    if (has < 2) throw new Broken(`two disks: ${o.ref} was confirmed as event ${a.value}, but it is on ${has} disk(s)`);
  }

  // ---------- what has to be true ----------

  private look(m: Machine): void {
    const { member, ledger } = m;
    if (member === undefined || ledger === undefined) return;
    const last = ledger.last();
    if (isBefore(m.most, member.lastEntry())) m.most = member.lastEntry();
    if (m.forgot !== undefined && member.isSure() && !isBefore(member.lastEntry(), m.forgot)) m.forgot = undefined;
    for (let seq = (this.checked.get(m.nr) ?? 0) + 1; seq <= last; seq++) {
      const line = ledger.line(seq);
      const known = this.truth[seq - 1];
      if (known === undefined) {
        this.truth.push(line);
        const ref = /"ref":"(\w+)"/.exec(line)?.[1];
        if (ref !== undefined && this.refs.has(ref)) throw new Broken(`once: ${ref} is in the market twice, the second time as event ${seq}`);
        if (ref !== undefined) this.refs.add(ref);
        if (line.includes('"command":{"type":"Halt"}')) this.count("halted");
        if (/"type":"(CancelAll|OperatorCancel)"/.test(line)) this.count("all cancelled");
        const orderId = Number(/"orderId":(\d+),"participant"/.exec(line)?.[1]) as OrderId;
        if (!Number.isNaN(orderId) && ledger.market.stateNow().book.ownerOf(orderId) === undefined) this.neverIn.add(orderId);
      } else if (known !== line) throw new Broken(`same: event ${seq} of machine ${m.nr} is ${line}, and another machine had ${known}`);
    }
    if (last > (this.checked.get(m.nr) ?? 0)) {
      const hash = stateHash(ledger.market.stateNow());
      const known = this.hashes.get(last);
      if (known !== undefined && known !== hash) throw new Broken(`state: machine ${m.nr} has another state after event ${last}`);
      this.hashes.set(last, hash);
    }
    this.checked.set(m.nr, last);
    const { commit, role, why } = member.state();
    if (commit < m.commit) throw new Broken(`forward: machine ${m.nr} knew ${m.commit} committed entries, and now ${commit}`);
    m.commit = commit;
    if (role === "quarantined") throw new Broken(`machine ${m.nr} is in quarantine, and nobody has done anything wrong: ${why}`);
    if (member.isReady()) {
      const lost = this.orders.find((o) => o.seq !== undefined && o.term <= member.term() && !(ledger.last() >= o.seq && ledger.line(o.seq).includes(`"ref":"${o.ref}"`)));
      if (lost !== undefined) throw new Broken(`stays: ${lost.ref} was confirmed as event ${lost.seq}, but machine ${m.nr}, the leader of term ${member.term()}, does not have it there`);
    }
  }

  // ---------- the end ----------

  /** No more trouble. Now everything has to go on, with nothing but what the operator's guide says. */
  private calmDown(): void {
    this.calm = true;
    this.tell("no more trouble");
    this.heal();
    for (const m of this.machines) {
      m.disk.full = false;
      m.disk.failFsync(0);
    }
    const isDone = (): boolean => {
      const states = this.machines.map((m) => m.member?.state());
      return this.orders.every((o) => o.seq !== undefined) && states.every((s) => s !== undefined && ["leader", "follower"].includes(s.role) && s.events === this.truth.length && s.commit === states[0]?.commit);
    };
    let round = 0;
    this.settleDown(isDone, "the end", () => {
      for (const m of this.machines) if (!this.isOn(m)) this.powerOn(m);
      this.trust();
      const leading = this.machines.some((m) => m.member?.isLeader() === true && m.member.term() === Math.max(...this.machines.map((x) => x.member?.term() ?? 0)));
      if (!leading && round++ % 6 === 0) {
        // The operator's program: ask the machine with the newest log first.
        const best = this.machines.filter((m) => ["leader", "follower"].includes(m.member?.state().role ?? "")).sort((a, b) => {
          const [x, y] = [a, b].map((m) => (m.member as Member).lastEntry()) as [{ i: number; t: number }, { i: number; t: number }];
          return y.t - x.t || y.i - x.i;
        })[0];
        if (best !== undefined) {
          this.does(best, (member) => {
            const q = member.stand();
            if (!q.ok) return;
            this.elections.set(best.nr, { term: q.value.term, pre: true });
            for (const o of NODES) if (o !== best.nr) this.send({ from: best.nr, to: o, question: q.value });
          });
        }
      }
      for (const o of this.orders) if (o.seq === undefined) this.submit(o);
    });
    const all = this.machines.map((m) => crc32((m.disk.read(`${DIR}/${LOG_NAME}`) ?? "")));
    if (new Set(all).size !== 1) throw new Broken("same: in the end the logs differ");
  }

  private settleDown(isDone: () => boolean, what: string, each: () => void): void {
    for (let k = 0; k < 400; k++) {
      if (isDone()) return;
      const wasCalm = this.calm;
      this.calm = true;
      this.now += 300; // so that the limit for each trader does not matter
      each();
      for (const m of this.machines) this.follow(m);
      for (let n = 0; n < 60 && this.messages.length > 0; n++) this.deliver();
      this.calm = wasCalm;
    }
    throw new Broken(`${what}: it does not go on. ${JSON.stringify(this.machines.map((m) => m.member?.state() ?? m.refused ?? "off"))}, not confirmed: ${this.orders.filter((o) => o.seq === undefined).length}`);
  }

  private count(what: string): void {
    this.happened[what] = (this.happened[what] ?? 0) + 1;
  }
  private tell(line: string): void {
    this.o.log?.(`${String(this.now).padStart(6)}  ${line}`);
  }
}

const copyOf = (disk: Disk): Disk => Object.assign(new Disk(), disk.copy());

/** What goes through a network is text. */
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

export const runCluster = (o: ClusterOptions): ClusterRun => new ClusterSim(o).run();
