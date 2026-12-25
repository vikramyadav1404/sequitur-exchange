// The rules of one machine (D83, D84), each one by itself, with questions and answers that are written by hand here. So there are also messages in
// here that a machine without a mistake never sends. test/cluster/member.test.ts has the stories, with three machines that talk to each other.

import { describe, expect, it } from "vitest";
import { encodeEntry, JOURNAL_NAME, parseEntry, type Entry } from "../../src/cluster/journal.js";
import { MarketLedger } from "../../src/cluster/marketLedger.js";
import { Member, MEMBER_NAME, type AskEntries, type AskVote, type Entries, type LogPiece, type Question, type Reply, type Vote } from "../../src/cluster/member.js";
import { crc32 } from "../../src/log/crc32.js";
import { Market } from "../../src/server/market.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { M, Machine, three } from "../support/machines.js";
import { buy, ManualClock, sell } from "../support/server.js";

const put = (m: Machine, name: string, text: string): void => {
  m.fs.create(`${M}/${name}`);
  m.fs.append(`${M}/${name}`, text);
  m.fs.fsync(`${M}/${name}`);
  m.fs.fsyncDir(M);
};
const read = (m: Machine, name: string): string => m.fs.read(`${M}/${name}`) as string;
type Lines = Extract<Entries, { kind: "entries" }>;
/** The next question of `asker`, and what `leader` answers, with something changed. */
const reply = <T extends Reply = Lines>(asker: Machine, leader: Machine, more: object = {}): T => ({ ...leader.member.answer(asker.member.ask() as AskEntries), ...more }) as T;
/** Where the journal on the disk of `m` begins. */
const baseOf = (m: Machine): { i: number; t: number; seq: number } => (JSON.parse(read(m, JOURNAL_NAME).split("\n")[0] as string) as { base: { i: number; t: number; seq: number } }).base;
/** Orders of somebody whom everybody knows already, so each of them is one entry. */
const orders = (leader: Machine, n: number, by = "Asha"): void => {
  for (let k = 0; k < n; k++) leader.order(by, buy(90 + (k % 5), 1));
};
/** Three machines, all with the same `n` orders of Asha. */
const busy = (n: number, keep?: number): [Machine, Machine, Machine] => {
  const all = three(keep);
  for (let k = 0; k < n; k++) {
    orders(all[0], 1);
    for (const m of [all[1], all[2], all[1], all[2]]) m.ask(all[0]);
  }
  return all;
};
const entries = (r: Lines): Entry[] => r.lines.map((l) => {
  const e = parseEntry(l);
  if (!e.ok) throw new Error(e.error);
  return e.value;
});

describe("what a machine says about itself", () => {
  it("is where it stands, and as the leader how far the others are", () => {
    const [one, two, last] = three();
    const at = one.member.lastEntry();
    const all = { term: 1, leader: 1, last: at, commit: at.i, events: 1, check: undefined, why: undefined };
    expect(one.who()).toEqual({ ...one.member.hello(), what: "is", state: { node: 1, id: one.member.hello().id, role: "leader", ...all, others: [2, 3].map((node) => ({ node, has: at.i, joined: true })) } });
    expect(two.who().state).toEqual({ node: 2, id: two.member.hello().id, role: "follower", ...all, others: [] });
    expect([one, two].map((m) => [m.member.isLeader(), m.member.isReady()])).toEqual([[true, true], [false, false]]);
    last.replace();
    expect(last.member.state()).toMatchObject({ role: "joining", term: 0, leader: undefined, last: { i: 0, t: 0 } });
    expect(two.stand(one)).toBe(true);
    expect([two.member.isLeader(), two.member.isReady()]).toEqual([true, false]); // nothing of its own term is committed yet
  });

  it.each([false, true])("is written down for the operator, and works the same if nobody listens (quiet: %s)", (isQuiet) => {
    const [one, two, last] = three(4, isQuiet);
    for (let k = 0; k < 30; k++) {
      orders(one, 1);
      two.ask(one);
      two.ask(one);
    }
    // Two of them have a newer leader, and the old one has something that nobody else has.
    const old = baseOf(one);
    last.follow(one);
    two.follow(one);
    const { i } = one.member.lastEntry();
    orders(one, 1);
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    one.member.takeWho(two.who());
    one.desk.settle();
    one.follow(two);
    // Something was changed on its way, twice.
    orders(two, 2);
    const r = reply(last, two);
    last.member.take({ ...r, lines: r.lines.map((l, k) => (k === 1 ? l.replace('"qty":1', '"qty":2') : l)) });
    last.replace();
    last.hear(one, two);
    expect(last.member.take(reply(last, two) as Entries)).toBe("log");
    const piece = two.member.answer(last.member.askLog()) as LogPiece;
    last.member.take({ ...piece, lines: (piece.lines ?? []).map((l, k) => (k === 7 ? l.replace('"qty":1', '"qty":2') : l)) });
    last.follow(two);
    // A state that is not the same, and a write that a power cut has cut short.
    const check = two.ledger.check();
    one.member.take(reply(one, two, { check: { seq: check?.seq, stateHash: "other" } }));
    const why = `after event ${check?.seq} its state hash is ${check?.stateHash}, and the one of machine 2 is other`;
    const at = one.member.lastEntry().i;
    put(one, JOURNAL_NAME, `${read(one, JOURNAL_NAME)}{"i":`);
    one.restart();
    expect([one, two, last].map((m) => m.member.state().role)).toEqual(["quarantined", "leader", "follower"]);
    expect(one.member.quarantined()).toBe(why);
    if (isQuiet) return expect(one.lines.length + two.lines.length + last.lines.length).toBe(0);
    const base = piece.base.i;
    expect(one.lines).toEqual([
      { what: "leader", term: 1, entry: 2 },
      { what: "not leader any more", term: 2, from: 2 },
      { what: "dropped", from: i + 1, to: i + 1, term: 1 },
      { what: "quarantine", why },
      { what: "cut", characters: 5, after: at },
    ]);
    const begun = [{ what: "log taken", from: 1, events: 0, entry: 1 }, { what: "joined", entry: 2 }];
    expect(two.lines).toEqual([...begun, { what: "leader", term: 2, entry: i + 1 }]);
    expect(last.lines).toEqual([
      ...begun,
      { what: "log taken", from: 1, events: old.seq, entry: old.i },
      { what: "bad entry", from: 2, behind: r.at.i + 1, why: "wrong checksum" },
      { what: "bad event", from: 2, behind: 7 },
      { what: "log taken", from: 2, events: piece.base.seq, entry: base },
      { what: "joined", entry: two.member.lastEntry().i },
    ]);
  });
});

describe("a start", () => {
  it("is refused if the machine does not know any more what it has promised", () => {
    const [, two] = busy(1);
    const good = JSON.parse(read(two, MEMBER_NAME)) as object;
    for (const more of [{ v: 2 }, { cluster: 5 }, { node: 4 }, { id: 7 }, { term: -1 }, { term: 1.5 }, { term: "1" }, { joined: "yes" }]) {
      put(two, MEMBER_NAME, JSON.stringify({ ...good, ...more }));
      expect(() => two.start(), JSON.stringify(more)).toThrow("m/member.json can't be read. This machine does not know any more what it has promised.");
    }
    put(two, MEMBER_NAME, "{");
    expect(() => two.start()).toThrow("can't be read");
    put(two, MEMBER_NAME, JSON.stringify(good));
    two.start();
    two.fs.remove(`${M}/${JOURNAL_NAME}`);
    expect(() => two.start()).toThrow("the journal in m is missing");
  });

  it("is refused if the market has lost events that are not in the journal any more", () => {
    const [, two] = busy(20, 4);
    const lines = two.events();
    const { seq } = baseOf(two);
    const cut = (n: number): void => {
      put(two, "log.ndjson", lines.slice(0, n).map((l) => `${l}\n`).join(""));
      for (const f of two.fs.list(M)) if (/^(snap|log\.mark)/.test(f)) two.fs.remove(`${M}/${f}`);
    };
    cut(seq - 1);
    expect(() => two.start()).toThrow(`the market in m ends with event ${seq - 1}, but the journal begins behind event ${seq}: events are missing`);
    cut(seq); // the rest comes out of the journal again
    two.start();
    expect([two.member.appliedTo(), two.ledger.last()]).toEqual([baseOf(two).i, seq]);
  });

  it("right after the first one goes on as the same machine, also after a power cut", () => {
    const [one, two, last] = three();
    last.replace();
    const { id } = last.member.hello();
    last.restart();
    expect([last.member.hello().id, last.member.state().role]).toEqual([id, "joining"]);
    expect(last.said).not.toContain("cut");
  });

  it("of a new cluster can begin with a market that is there already", () => {
    const clock = new ManualClock();
    const fs = new MemoryFileSystem();
    const market = Market.open({ fs, dir: M, clock, makeKey: () => "key" });
    const joined = market.join("Asha", undefined);
    for (let k = 0; k < 3; k++) market.submit((joined.ok ? joined.value.participant : "") as never, buy(100, 1), false);
    market.close();
    const open = (first: boolean) => Member.open({ fs, dir: M, ledger: MarketLedger.open({ fs, dir: M, clock, makeKey: () => "key" }), node: 1, cluster: "test", makeId: () => "x", first });
    expect(() => open(false)).toThrow("has a market with 4 events, but it never was in this cluster");
    const one = open(true);
    expect([one.lastEvent(), one.lastEntry(), one.state().role, joined.ok]).toEqual([4, { i: 1, t: 0 }, "follower", true]);
  });
});

describe("standing for election", () => {
  it("is only for a machine that counts and does not lead already", () => {
    const [one, two, last] = three();
    expect(one.member.stand()).toEqual({ ok: false, error: "this machine is the leader already" });
    expect(one.member.leadAlone([two.who(), last.who()])).toBe("this machine is the leader already");
    last.replace();
    expect(last.member.stand()).toMatchObject({ ok: false, error: "machine 3 is new and does not have everything yet" });
    expect(() => last.member.standNow()).toThrow("this machine may not stand for election");
    expect(two.member.stand()).toEqual({ ok: true, value: { ...two.member.hello(), what: "vote", term: 2, last: two.member.lastEntry(), pre: true } });
    expect(two.member.standNow()).toEqual({ ...two.member.hello(), what: "vote", term: 2, last: two.member.lastEntry(), pre: false });
    expect(() => two.member.propose("note", "{}")).toThrow("only the leader writes new entries");
  });

  it("without votes takes a term that is newer than all that the others know", () => {
    const [one, two, last] = three();
    one.restart();
    two.replace();
    last.replace();
    expect(one.member.leadAlone([{ ...two.who(), term: 7 }, last.who()])).toBeUndefined();
    expect([one.member.term(), one.member.isLeader()]).toEqual([8, true]);
  });

  it("is won with a vote for this term, and a vote that names a newer term ends it", () => {
    const [, two, last] = three();
    const yes = last.member.answer(two.member.standNow()) as Vote;
    expect(two.member.takeVote({ ...yes, yes: false })).toBe(false);
    expect(two.member.takeVote({ ...yes, pre: true })).toBe(false);
    expect(two.member.takeVote({ ...yes, yes: false, term: 6 })).toBe(false);
    expect([two.member.term(), two.member.takeVote({ ...yes, term: 6 })]).toEqual([6, false]); // it is no candidate any more
    const again = last.member.answer(two.member.standNow()) as Vote;
    expect([two.member.takeVote(again), two.member.takeVote(again), two.member.lastEntry().t]).toEqual([true, false, 7]);
  });
});

describe("a vote", () => {
  /** Machine 3 has entries up to { i, t: 2 } and knows term 3. */
  const voter = (): { last: Machine; i: number } => {
    const [one, two, last] = busy(2);
    expect(two.stand(last)).toBe(true);
    orders(two, 2);
    last.follow(two);
    last.member.answer({ ...one.member.hello(), term: 3, what: "who" });
    return { last, i: last.member.lastEntry().i };
  };
  const ask = (last: { i: number; t: number }, more: object = {}): AskVote => ({ from: 1, id: "one", term: 4, what: "vote", pre: false, last, ...more });

  it("goes to nobody who has less: an older last term, or the same one and fewer entries", () => {
    for (const pre of [false, true]) {
      const { i } = voter();
      for (const [at, yes] of [
        [{ i, t: 2 }, true], [{ i: i + 1, t: 2 }, true], [{ i: 3, t: 3 }, true], // a newer last term counts more than the number of entries
        [{ i: i - 1, t: 2 }, false], [{ i: i + 50, t: 1 }, false], [{ i, t: 1 }, false],
      ] as const) {
        const v = voter().last.member.answer(ask(at, { pre })) as Vote;
        expect([v.what, v.pre, v.yes], JSON.stringify(at)).toEqual(["voted", pre, yes]);
        expect(v.why).toBe(yes ? "" : `machine 3 has more: up to entry ${i} of term 2, and machine 1 up to entry ${at.i} of term ${at.t}`);
      }
    }
  });

  it("is for a term that is new, or for one in which nobody else has it", () => {
    const at = { i: 1_000, t: 3 };
    const { last } = voter();
    const known = "machine 3 knows term 3 already";
    for (const term of [2, 3]) expect(last.member.answer(ask(at, { pre: true, term }))).toMatchObject({ yes: false, why: known });
    expect(last.member.answer(ask(at, { term: 2 }))).toMatchObject({ yes: false, why: known });
    expect(last.member.answer(ask(at, { term: 3 }))).toMatchObject({ yes: true });
    expect(last.member.answer(ask(at, { term: 3 }))).toMatchObject({ yes: true }); // the same one asks again
    expect(last.member.answer(ask(at, { term: 3, id: "another one" }))).toMatchObject({ yes: false, why: "machine 3 has voted for somebody else in term 3" });
  });
});

describe("the answer of a leader", () => {
  const ask = (m: Machine, at: { i: number; t: number }, more: object = {}): AskEntries => ({ ...m.member.hello(), what: "entries", nr: `${m.member.askWho().nr}/0`, at, commit: 0, joined: true, ...more });

  it("comes at once if there is news in it, and can wait otherwise", () => {
    const [one, two] = busy(3);
    const { i, t } = one.member.lastEntry();
    const commit = one.member.committedTo();
    for (const [at, more, news] of [[{ i, t }, { commit }, false], [{ i: i - 1, t }, { commit }, true], [{ i, t }, { commit: commit - 1 }, true], [{ i: i + 1, t }, { commit: commit + 1 }, false]] as const) {
      expect(one.member.hasNews(ask(two, at, more)), JSON.stringify([at, more])).toBe(news);
    }
    expect(two.member.hasNews(ask(one, { i, t }, { commit }))).toBe(true); // it has to say that it does not lead
  });

  it("is no if it does not lead, and says who does", () => {
    const [one, two, last] = three();
    const q = ask(last, last.member.lastEntry());
    const no = { ...two.member.hello(), what: "next", nr: q.nr, kind: "no", why: "machine 2 is not the leader" };
    expect(two.member.answer(q)).toEqual({ ...no, leader: 1 });
    two.member.lose();
    expect(two.member.answer(q)).toEqual({ ...no, leader: undefined });
    one.member.lose(); // only a follower can lose its leader
    expect([one.member.leaderNow(), one.member.answer(q)]).toMatchObject([1, { kind: "entries" }]);
  });

  it("leads a follower with other entries back to the last place that can be the same", () => {
    const [one, two, last] = busy(3);
    const i = one.member.lastEntry().i;
    expect(two.stand(last)).toBe(true); // entry i + 1 is its first one
    last.follow(two);
    orders(two, 3);
    const back = (at: { i: number; t: number }): unknown => (two.member.answer(ask(last, at)) as { at?: unknown }).at;
    expect(back({ i: i + 9, t: 1 })).toEqual({ i, t: 1 }); // far behind the end
    expect(back({ i: i + 9, t: 2 })).toEqual({ i: i + 4, t: 2 });
    expect(back({ i: i + 2, t: 1 })).toEqual({ i, t: 1 });
    expect(back({ i: i - 1, t: 2 })).toEqual({ i: i - 2, t: 1 }); // at the place itself they differ
    expect(back({ i: i + 1, t: 0 })).toEqual({ i: 1, t: 0 }); // the base, and not before it
    expect(two.member.answer(ask(last, { i: 0, t: 0 }))).toMatchObject({ kind: "base", base: { i: 1, t: 0, seq: 0 } });
    expect(two.member.answer(ask(last, { i: 1, t: 1 }))).toMatchObject({ kind: "base" });
    // The same if the journal begins with an entry of a later term than his.
    const [leader, , third] = busy(20, 4);
    const { i: from, t } = baseOf(leader);
    expect([t, leader.member.answer(ask(third, { i: from + 3, t: 0 }))]).toMatchObject([1, { kind: "back", at: { i: from, t: 1 } }]);
  });

  it("keeps in mind the most that a machine has said, and begins anew with a machine in its place", () => {
    const [one, two, last] = busy(3);
    const { i, t } = one.member.lastEntry();
    one.member.answer(ask(two, { i: i - 1, t }));
    expect(one.member.state().others[0]).toEqual({ node: 2, has: i, joined: true });
    // Machine 3 is one entry behind when machine 2 confirms the next one.
    orders(one, 2);
    one.member.answer(ask(last, { i: i + 1, t }));
    one.member.answer(ask(two, { i: i + 2, t }));
    expect(one.member.committedTo()).toBe(i + 2);
    one.member.answer(ask(two, { i: 1, t: 0 }, { id: "an empty one", joined: false }));
    expect(one.member.state()).toMatchObject({ commit: i + 2, others: [{ node: 2, has: 0, joined: false }, { node: 3, has: i + 1 }] });
    one.member.answer(ask(last, { i: i + 1, t }));
    expect(one.member.committedTo()).toBe(i + 2); // what is committed stays committed
  });

  it("to a machine that takes the log has only events that are not in the journal, and nothing for somebody with another log", () => {
    const [one, , last] = busy(20, 4);
    const base = baseOf(one);
    const log = (after: number, line: string): LogPiece => one.member.answer({ ...last.member.hello(), what: "log", nr: "nr", after, line } as Question) as LogPiece;
    const all = one.events();
    expect(base.seq).toBeLessThan(one.ledger.last());
    expect(log(0, "")).toEqual({ ...one.member.hello(), what: "piece", nr: "nr", lines: all.slice(0, base.seq), base, notes: read(one, "names.key"), check: one.ledger.check() });
    expect(log(5, all[4] as string).lines).toEqual(all.slice(5, base.seq));
    expect(log(base.seq + 1, all[base.seq] as string).lines).toEqual([]);
    expect(log(5, all[5] as string).lines).toBeUndefined();
    expect(log(one.ledger.last(), "another line").lines).toBeUndefined();
    // Somebody can be ahead of a leader that has just begun. That is not wrong.
    expect(log(one.ledger.last() + 1, "a line that it does not know").lines).toEqual([]);
  });
});

describe("a follower", () => {
  it("gets nothing from somebody who does not lead, forgets who led, and starts again from its end", () => {
    const [one, two, last] = busy(2);
    expect(one.member.ask()).toBeUndefined(); // a leader asks nobody
    const no = reply(last, two) as Entries;
    expect(no.kind).toBe("no");
    expect([last.member.take(no), last.member.leaderNow()]).toEqual(["lost", undefined]);
    expect((last.member.ask() as AskEntries).at).toEqual(last.member.lastEntry());
    last.follow(one);
    expect(last.member.leaderNow()).toBe(1);
    last.member.lose();
    expect(last.member.leaderNow()).toBeUndefined();
  });

  it("takes the term of every answer, also of one that it does not use", () => {
    const [one, two, last] = busy(2);
    const r = reply(two, one);
    expect([two.member.take({ ...r, term: 4 }), two.member.term()]).toEqual(["again", 4]);
    expect([two.member.take({ ...r, term: 5 }), two.member.term()]).toEqual(["ignored", 5]); // a copy of it
    // A machine that leads meanwhile does not use the answer to what it had asked before.
    const old = reply(last, one);
    expect(last.stand(one)).toBe(true);
    expect([last.member.take(old), last.member.leaderNow(), last.member.isLeader()]).toEqual(["ignored", 3, true]);
    expect([last.member.take({ ...old, term: 9 }), last.member.isLeader(), last.member.term()]).toEqual(["ignored", false, 9]);
  });

  it("says once that it does not lead any more", () => {
    const [one, two] = three();
    for (const term of [4, 5, 6]) one.member.answer({ ...two.member.hello(), term, what: "who" });
    two.member.answer({ ...one.member.hello(), term: 9, what: "who" });
    expect([one.lines.slice(1), two.said]).toEqual([[{ what: "not leader any more", term: 4, from: 2 }], ["log taken", "joined"]]);
  });

  it("believes that somebody leads only if he says so himself, in this term", () => {
    const [one, two, last] = three();
    const says = one.who();
    const hears = (m: Machine, more: object): unknown => {
      m.member.lose();
      m.member.takeWho({ ...says, ...more });
      return m.member.leaderNow();
    };
    expect(hears(last, {})).toBe(1);
    expect(hears(last, { state: { ...says.state, role: "follower" } })).toBeUndefined();
    last.member.answer({ ...two.member.hello(), term: 2, what: "who" });
    expect(hears(last, {})).toBeUndefined(); // he does not know term 2 yet
    expect(hears(last, { term: 2 })).toBe(1);
    expect(hears(one, { from: 2 })).toBe(1); // a leader knows that it is one
  });

  it("keeps the entries that are the same, and drops the others from the first one that is not", () => {
    const [one, two, last] = busy(3);
    const { i, t } = one.member.lastEntry();
    orders(one, 1);
    // The answer begins with an entry that machine 2 has.
    const q = two.member.ask() as AskEntries;
    const r = one.member.answer({ ...q, at: { i: i - 1, t } }) as Lines;
    expect(entries(r).map((e) => e.i)).toEqual([i, i + 1]);
    expect([two.member.take(r), two.member.lastEntry(), two.said.includes("dropped")]).toEqual(["again", { i: i + 1, t }, false]);
    // Nothing new in it at all.
    const same = one.member.answer({ ...(two.member.ask() as AskEntries), at: { i: i - 1, t } }) as Lines;
    expect([two.member.take(same), two.member.lastEntry(), two.member.quarantined()]).toEqual(["again", { i: i + 1, t }, undefined]);
    expect(two.said).not.toContain("dropped");
    // Only the last entry of machine 1 is another one than the first one of the new leader.
    last.follow(two); // two does not lead, so nothing comes
    const [a, b, c] = busy(3);
    orders(a, 1);
    expect(b.stand(c)).toBe(true);
    a.member.takeWho(b.who());
    a.follow(b);
    expect([a.lines.at(-1), a.member.lastEntry()]).toEqual([{ what: "dropped", from: i + 1, to: i + 1, term: 1 }, b.member.lastEntry()]);
  });

  it("uses an answer up to an entry that does not follow the one before it", () => {
    const [one, two] = busy(3);
    const { i } = one.member.lastEntry();
    orders(one, 4);
    const r = reply(two, one);
    expect(two.member.take({ ...r, lines: r.lines.filter((_, k) => k !== 2) })).toBe("again");
    expect([two.lines.at(-1), two.member.lastEntry().i]).toEqual([{ what: "bad entry", from: 1, behind: i + 2, why: `it has the number ${i + 4}` }, i + 2]);
    two.follow(one);
    expect(two.events()).toEqual(one.events());
  });

  it("knows the number of the next event also behind an entry that is none", () => {
    const [, two, last] = busy(3);
    expect(two.stand(last)).toBe(true);
    last.follow(two); // its newest entry is the beginning of a term now
    orders(two, 1);
    last.follow(two);
    expect([last.events(), last.ledger.last()]).toEqual([two.events(), 5]);
    expect(read(last, "names.key").split("\n").map((l) => l.replace(/\d{6,}/, "n"))).toEqual([expect.stringContaining("key of"), '{"name":"Asha","claim":n}']); // and nothing else is in there
  });

  it("makes its journal shorter after twice as many entries as it has to keep", () => {
    const [one, two] = busy(0, 4);
    let isShorter = false;
    for (let k = 0; k < 30; k++) {
      orders(one, 1);
      two.ask(one);
      two.ask(one);
      const behind = one.member.appliedTo() - baseOf(one).i;
      expect(behind).toBeLessThan(8);
      isShorter ||= behind === 4;
    }
    expect(isShorter).toBe(true);
  });
});

describe("going back", () => {
  /** Machine 2 has led in term 2 and nobody has heard of its last three orders. Now it follows. `c`: its last committed entry. */
  const tail = (): { one: Machine; two: Machine; c: number } => {
    const [one, two, last] = busy(3);
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    const c = two.member.committedTo();
    orders(two, 4);
    two.restart();
    two.member.answer({ ...one.member.hello(), term: 3, what: "who" });
    expect([two.member.committedTo(), two.member.lastEntry()]).toEqual([c - 1, { i: c + 4, t: 2 }]); // what it knows after a start: the last event
    return { one, two, c: c - 1 };
  };
  const answer = (two: Machine, more: object): Entries => ({ from: 1, id: "one", term: 3, what: "next", nr: (two.member.ask() as AskEntries).nr, ...more }) as Entries;
  const next = (two: Machine): unknown => (two.member.ask() as AskEntries).at;

  it("goes to the newest entry that is not behind the place of the leader, and not from a newer term", () => {
    for (const [at, to] of [
      [(c: number) => ({ i: c + 3, t: 2 }), (c: number) => ({ i: c + 3, t: 2 })],
      [(c: number) => ({ i: c + 4, t: 2 }), (c: number) => ({ i: c + 4, t: 2 })],
      [(c: number) => ({ i: c + 90, t: 2 }), (c: number) => ({ i: c + 4, t: 2 })], // always at least one back
      [(c: number) => ({ i: c + 3, t: 1 }), (c: number) => ({ i: c, t: 1 })],
      [(c: number) => ({ i: c + 3, t: 0 }), (c: number) => ({ i: c, t: 1 })], // not before what is committed
      [(c: number) => ({ i: c, t: 1 }), (c: number) => ({ i: c, t: 1 })],
    ] as const) {
      const { two, c } = tail();
      expect(two.member.take(answer(two, { kind: "back", at: at(c) }))).toBe("again");
      expect(next(two), JSON.stringify(at(c))).toEqual(to(c));
      expect(two.member.quarantined()).toBeUndefined();
    }
  });

  it("goes on from the beginning of the leader's journal if it has that entry, and takes the log otherwise", () => {
    const { two, c } = tail();
    two.member.take(answer(two, { kind: "back", at: { i: c, t: 1 } }));
    expect(two.member.take(answer(two, { kind: "base", base: { i: c + 2, t: 2, seq: 5 } }))).toBe("again");
    expect(next(two)).toEqual({ i: c + 2, t: 2 });
    expect(two.member.take(answer(two, { kind: "base", base: { i: c + 2, t: 2, seq: 5 } }))).toBe("log"); // it was there already
    expect(two.member.take(answer(two, { kind: "base", base: { i: c + 4, t: 3, seq: 5 } }))).toBe("log");
  });

  it("never touches what is committed: then somebody has another history, and this machine stops", () => {
    const stops = (two: Machine, r: Reply, why: string): void => {
      const before = read(two, JOURNAL_NAME);
      expect(two.member.take(r as Entries)).toBe("again");
      expect(two.member.quarantined()).toBe(why);
      expect([two.member.ask(), two.member.state().role, two.member.leaderNow()]).toEqual([undefined, "quarantined", undefined]);
      expect(read(two, JOURNAL_NAME)).toBe(before);
    };
    const { two, c } = tail();
    stops(two, answer(two, { kind: "back", at: { i: c - 1, t: 1 } }), `the leader has something else than what was committed here, from entry ${c} on`);
    const [, b] = busy(3);
    const at = b.member.lastEntry().i; // everything that it has is committed
    stops(b, answer(b, { kind: "back", at: { i: at + 2, t: 2 } }), `the leader has something else than what was committed here, from entry ${at + 3} on`);
    const [, d] = busy(3);
    const other = encodeEntry({ i: at, t: 3, kind: "begin", text: "1" });
    stops(d, answer(d, { kind: "entries", at: { i: at - 1, t: 1 }, lines: [other], commit: at, whole: at, check: undefined }), `machine 1 has another entry ${at} than the one that was committed here`);
  });
});

describe("taking the log of another machine", () => {
  const piece = (m: Machine, more: Partial<LogPiece> & Pick<LogPiece, "base">): LogPiece => ({ from: 1, id: "one", term: 1, what: "piece", nr: m.member.askLog().nr, lines: [], notes: read(m, "names.key"), check: undefined, ...more });

  it("stops for good if it is another history", () => {
    const why = (m: Machine, more: Parameters<typeof piece>[1]): string | undefined => {
      const before = read(m, JOURNAL_NAME);
      expect(m.member.take(piece(m, more))).toBe("again");
      expect(read(m, JOURNAL_NAME)).toBe(before);
      return m.member.quarantined();
    };
    const fresh = (): Machine => busy(30)[1];
    const { i } = fresh().member.lastEntry();
    const seq = fresh().ledger.last();
    const check = fresh().ledger.check();
    expect(check?.seq).toBe(25);
    expect(why(fresh(), { lines: undefined, base: { i: 9, t: 1, seq: 9 } })).toBe(`the log of machine 1 does not have event ${seq} of this machine, or it has another one there`);
    expect(why(fresh(), { base: { i: i + 5, t: 1, seq }, check: { seq: 25, stateHash: "other" } })).toBe(`after event 25 its state hash is ${check?.stateHash}, and the one of machine 1 is other`);
    const history = "machine 1 begins its journal in another history than the one that was committed here";
    for (const at of [1, 2, i - 1, i]) expect(why(fresh(), { base: { i: at, t: 7, seq: 3 } }), `entry ${at}`).toBe(history);
    expect(why(fresh(), { base: { i: i - 1, t: 1, seq: 3 }, check })).toBeUndefined(); // the same history
  });

  it("goes on in the journal of the leader, also if this machine had entries at that place that were never committed", () => {
    const [one, two, last] = busy(3);
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    const { i } = two.member.lastEntry();
    orders(two, 4);
    two.member.answer({ ...one.member.hello(), term: 3, what: "who" });
    const base = { i: i + 2, t: 3, seq: two.ledger.last() };
    expect(two.member.take(piece(two, { term: 3, base }))).toBe("again");
    expect([two.lines.at(-1), two.member.lastEntry(), two.member.committedTo(), two.member.appliedTo()]).toEqual([{ what: "log taken", from: 1, events: base.seq, entry: i + 2 }, { i: i + 2, t: 3 }, i + 2, i + 2]);
    expect((two.member.ask() as AskEntries).at).toEqual({ i: i + 2, t: 3 });
    two.restart(); // the market ends exactly where the journal begins
    expect([two.member.lastEntry(), two.ledger.last()]).toEqual([{ i: i + 2, t: 3 }, base.seq]);
  });

  it("can end with a leader that has the entries: what is in the market already comes a second time, and has to be the same", () => {
    const start = (): { two: Machine; last: Machine } => {
      const [one, two, last] = three([4, 1_000, 4]);
      for (let k = 0; k < 40; k++) {
        orders(one, 1);
        two.ask(one);
        two.ask(one);
      }
      expect(last.member.take(reply(last, one) as Entries)).toBe("log");
      const all = one.member.answer(last.member.askLog()) as LogPiece;
      expect(last.member.take({ ...all, lines: all.lines?.slice(0, 20) })).toBe("log");
      expect(two.stand(last)).toBe(true);
      last.member.takeWho(two.who());
      return { two, last };
    };
    const good = start();
    good.last.follow(good.two);
    expect([good.last.member.quarantined(), good.last.events()]).toEqual([undefined, good.two.events()]);

    const { two, last } = start();
    const r = reply(last, two);
    const lines = entries(r).map((e) => {
      if (e.seq !== 9) return encodeEntry(e);
      const body = e.text.replace(/,"crc":"\w+"\}$/, "}").replace('"qty":1', '"qty":2');
      return encodeEntry({ ...e, text: `${body.slice(0, -1)},"crc":"${crc32(body)}"}` });
    });
    last.member.take({ ...r, lines });
    expect(last.member.quarantined()).toBe("event 9 is another one in the market than the committed one");
  });
});
