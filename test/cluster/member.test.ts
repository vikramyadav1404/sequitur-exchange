// The protocol of three machines (D83, D84), one rule after the other. The orders of things that nobody thinks of are tried by
// test/cluster/simulator.test.ts and `npm run cluster:sim`.

import { describe, expect, it } from "vitest";
import { JOURNAL_NAME } from "../../src/cluster/journal.js";
import { Member, MEMBER_NAME, type AskEntries, type Entries, type LogPiece, type Vote } from "../../src/cluster/member.js";
import { crc32 } from "../../src/log/crc32.js";
import { buy, sell } from "../support/server.js";
import { M, Machine, three } from "../support/machines.js";

const isYes = (seq: number) => ({ ok: true, value: seq });

describe("an order", () => {
  it("is confirmed when it is on two disks, and nobody sees it before that", () => {
    const [one, two, last] = three();
    const heard = one.order("Asha", buy(100, 5, { ref: "a" }));
    expect([heard.answer, one.ledger.last(), one.member.lastEntry().i > one.member.committedTo()]).toEqual([undefined, 1, true]);
    two.ask(one); // it gets the entry and writes it down, but the leader does not know that yet
    expect([heard.answer, one.ledger.last(), two.ledger.last()]).toEqual([undefined, 1, 1]);
    two.ask(one); // the next question says it
    expect([heard.answer, one.ledger.last(), last.ledger.last()]).toEqual([isYes(2), 2, 1]);
    two.ask(one);
    last.follow(one);
    expect([two.events(), last.events()]).toEqual([one.events(), one.events()]);
  });

  it("is not confirmed as long as the leader is alone, and by nobody else than the leader", () => {
    const [one, two] = three();
    const heard = one.order("Asha", buy(100, 5, { ref: "a" }));
    for (let k = 0; k < 5; k++) one.desk.settle();
    expect(heard.answer).toBeUndefined();
    expect(two.order("Asha", buy(100, 5, { ref: "a" })).answer).toMatchObject({ ok: false, why: "no leader" });
  });

  it("counts once, however often it comes: while it is on its way, after it was confirmed, and to the next leader", () => {
    const [one, two, last] = three();
    const body = buy(100, 5, { ref: "a" });
    const heard = [one.order("Asha", body), one.order("Asha", body)];
    expect(one.order("Asha", { ...body, qty: 6 }).answer).toMatchObject({ ok: false, why: "used" });
    two.follow(one);
    expect([...heard.map((h) => h.answer), one.order("Asha", body).answer]).toEqual([isYes(2), isYes(2), isYes(2)]);
    last.follow(one);
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    expect(two.order("Asha", body).answer).toEqual(isYes(2));
    expect(two.order("Asha", { ...body, qty: 6 }).answer).toMatchObject({ ok: false, why: "used" });
  });

  it("whose leader is replaced before it is confirmed: the sender hears that nobody knows, and the next leader takes it once", () => {
    const [one, two, last] = three();
    const body = buy(100, 5, { ref: "a" });
    const heard = one.order("Asha", body);
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    one.member.takeWho(two.who());
    one.desk.settle();
    expect(heard.answer).toMatchObject({ ok: false, why: "not confirmed" });
    const again = two.order("Asha", body);
    last.follow(two);
    one.follow(two);
    expect([again.answer, one.said.includes("dropped"), one.events()]).toEqual([isYes(2), true, two.events()]);
    expect(two.events().filter((l) => l.includes('"ref":"a"'))).toHaveLength(1);
  });

  it("whose sender was new keeps his claim to the name on every machine (B41)", () => {
    const [one, two, last] = three();
    const joined = one.desk.join("Asha", undefined);
    const { token, participant } = joined.ok ? joined.value : { token: "", participant: "" };
    one.order(participant, buy(100, 5, { ref: "a" }));
    two.follow(one);
    last.follow(one);
    for (const m of [one, two, last]) expect([m.ledger.market.who(token), m.ledger.market.pseudonyms()], `machine ${m.nr}`).toEqual([participant, [{ participant, name: "Asha" }]]);
    two.restart();
    expect([two.ledger.market.who(token), two.ledger.market.pseudonyms()]).toEqual([participant, [{ participant, name: "Asha" }]]);
    expect(two.ledger.market.join("asha", undefined)).toMatchObject({ ok: false, why: "taken" });
    let revoked: unknown;
    one.desk.revoke("Asha" as never, (a) => (revoked = a));
    expect(revoked).toBeUndefined();
    two.follow(one);
    expect(revoked).toMatchObject({ ok: true });
    for (const m of [one, two]) expect(m.ledger.market.who(token)).toBeUndefined();
  });
});

describe("a name", () => {
  it("stands on every machine only in names.key and in the journal, also on an empty one that takes the place of another; in the log is the pseudonym (D91)", () => {
    const [one, two, last] = three(2); // so that the leader has cut its journal when the empty machine comes
    const joined = one.desk.join("Asha", undefined);
    const { participant, token } = joined.ok ? joined.value : { participant: "", token: "" };
    for (let k = 0; k < 9; k++) {
      one.order(participant, buy(100, 1, { ref: `r${k}` }));
      for (const m of [two, last]) m.follow(one);
    }
    two.replace();
    two.hear(one, last);
    two.follow(one);
    for (const m of [one, two, last]) {
      const files = m.fs.list(M).filter((name) => (m.fs.read(`${M}/${name}`) as string).includes("Asha"));
      expect(files.filter((name) => name !== "names.key" && !name.startsWith("journal")), `machine ${m.nr}`).toEqual([]);
      expect([files.includes("names.key"), m.events().length, m.events().filter((l) => l.includes(`"participant":"${participant}"`)).length]).toEqual([true, 10, 9]);
      expect([m.ledger.market.pseudonyms(), m.ledger.market.who(token)]).toEqual([[{ participant, name: "Asha" }], participant]);
    }
    // The empty machine can lead, and has as much room for names as the others: Asha counts there once, not once more for her pseudonym.
    let free = 0;
    while (two.ledger.market.join(`T${free}`, undefined).ok) free++;
    expect(free).toBe(996);
  });

  it("whose claim is in the file is taken on every machine, also if it was in no command yet", () => {
    const [one, two] = three();
    const joined = one.desk.join("Asha", undefined);
    one.desk.revoke("Asha" as never, () => {});
    two.follow(one);
    expect([joined.ok, two.ledger.last(), two.ledger.market.join("asha", undefined)]).toMatchObject([true, 1, { ok: false, why: "taken" }]);
  });
});

describe("a vote", () => {
  it("is given once in a term, is on the disk before it is given, and goes only to somebody with as much", () => {
    const [one, two, last] = three();
    const q1 = one.member.standNow();
    const q2 = two.member.standNow();
    expect(last.member.answer(q1)).toMatchObject({ yes: true });
    last.restart();
    expect([last.member.answer(q1), last.member.answer(q2)]).toMatchObject([{ yes: true }, { yes: false, why: expect.stringContaining("has voted for somebody else") }]);
    // More entries do not help if they are from an older term.
    const [a, b, c] = three();
    a.order("Asha", buy(100, 5, { ref: "x" }));
    a.order("Asha", buy(100, 5, { ref: "y" }));
    expect(b.stand(c)).toBe(true);
    c.follow(b);
    expect(a.stand(c)).toBe(false);
    expect(a.member.lastEntry().i).toBeGreaterThan(c.member.lastEntry().i);
  });

  it("that comes late is for its own term only, and the first question changes nothing", () => {
    const [one, two, last] = three();
    const late = last.member.answer(two.member.standNow()) as Vote;
    two.member.standNow();
    expect(two.member.takeVote(late)).toBe(false);
    const before = [one, last].map((m) => m.fs.read(`${M}/${MEMBER_NAME}`));
    const q = two.member.stand();
    expect(q.ok && [one, last].map((m) => (m.member.answer(q.value) as Vote).yes)).toEqual([true, true]);
    expect([one, last].map((m) => m.fs.read(`${M}/${MEMBER_NAME}`))).toEqual(before);
    expect(one.member.isLeader()).toBe(true);
  });
});

describe("an old leader", () => {
  it("confirms nothing any more, stops when it hears of the new term, and is a follower after every start", () => {
    const [one, two, last] = three();
    expect(two.stand(last)).toBe(true);
    const heard = one.order("Asha", buy(100, 5, { ref: "a" }));
    expect(one.member.isLeader()).toBe(true); // it does not know yet
    const q = last.member.ask() as AskEntries;
    expect(last.member.take(one.member.answer(q) as Entries)).toBe("lost");
    expect([one.member.isLeader(), one.member.term()]).toEqual([false, 2]);
    one.desk.settle();
    expect(heard.answer).toMatchObject({ ok: false, why: "not confirmed" });
    two.restart();
    expect([two.member.isLeader(), two.member.term(), two.member.state().role]).toEqual([false, 2, "follower"]);
  });

  it("can't use what somebody had before: entries of an older term are committed only with one of its own", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "a" }));
    two.ask(one); // on two disks, but nobody knows it
    one.restart();
    expect(one.stand(last)).toBe(true);
    const { i } = one.member.lastEntry();
    const q = { ...two.member.hello(), term: one.member.term(), what: "entries", nr: "x", at: { i: i - 1, t: 1 }, commit: 0, joined: true } as const;
    one.member.answer(q);
    expect(one.member.committedTo()).toBeLessThan(i - 1);
    two.follow(one);
    expect(one.member.committedTo()).toBe(i);
  });
});

describe("answers", () => {
  it("count only for the question that was asked last, also after a restart (B38)", () => {
    const [one, two] = three();
    const old = one.member.answer(two.member.ask() as AskEntries) as Entries;
    one.order("Asha", buy(100, 5, { ref: "a" }));
    const fresh = one.member.answer(two.member.ask() as AskEntries) as Entries;
    expect([two.member.take(old), two.member.take(fresh), two.member.take(fresh)]).toEqual(["ignored", "again", "ignored"]);
    const late = one.member.answer(two.member.ask() as AskEntries) as Entries;
    two.restart();
    two.member.ask();
    expect(two.member.take(late)).toBe("ignored");
  });

  it("with a newer term are used all the same if they are the ones that were asked for (B40)", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "a" }));
    one.restart();
    expect(two.stand(last)).toBe(true);
    const q = one.member.ask() as AskEntries; // it does not know the new term
    expect(one.member.take(two.member.answer(q) as Entries)).toBe("again");
    one.follow(two);
    expect([one.member.quarantined(), one.member.lastEntry()]).toEqual([undefined, two.member.lastEntry()]);
  });

  it("of a leader of an older term are not used, whatever is in them", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "a" }));
    last.member.answer(two.member.standNow()); // now machine 3 knows term 2
    const before = last.member.lastEntry();
    const r = one.member.answer({ ...(last.member.ask() as AskEntries), term: 1 }) as Entries;
    expect(r).toMatchObject({ kind: "entries", term: 1 });
    expect([last.member.take(r), last.member.lastEntry()]).toEqual(["lost", before]);
  });

  it("commit only what is known to be the same, and not an entry of an older term that is at this place here", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "a" }));
    expect(two.stand(last)).toBe(true);
    last.follow(two); // now another entry is committed at the place where machine 1 has the order
    one.restart();
    expect(one.member.lastEntry().i).toBeGreaterThanOrEqual(two.member.committedTo());
    expect(one.ask(two)).toBe("again"); // it goes back
    const r = two.member.answer(one.member.ask() as AskEntries) as Extract<Entries, { kind: "entries" }>;
    one.member.take({ ...r, lines: r.lines.map((l) => l.replace('"begin":2', '"begin":3')) });
    expect([one.said.at(-1), one.member.committedTo(), one.ledger.last()]).toEqual(["bad entry", r.commit - 1, 1]);
    one.follow(two);
    expect([one.member.quarantined(), one.events()]).toEqual([undefined, two.events()]);
  });

  it("with a changed entry are used up to there, and the rest is asked for again", () => {
    const [one, two] = three();
    for (const ref of ["a", "b", "c"]) one.order("Asha", buy(100, 5, { ref }));
    const r = one.member.answer(two.member.ask() as AskEntries) as Extract<Entries, { kind: "entries" }>;
    expect(r.lines.length).toBeGreaterThan(2);
    const bad = r.lines.map((l, k) => (k === 2 ? l.replace('"qty":5', '"qty":6') : l));
    expect(two.member.take({ ...r, lines: bad })).toBe("again");
    expect([two.said.at(-1), two.member.lastEntry().i]).toEqual(["bad entry", r.at.i + 2]);
    two.follow(one);
    expect(two.events()).toEqual(one.events());
  });
});

describe("a new machine", () => {
  it("does not vote or count before it has everything, and first hears from both others which terms there are", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "a" }));
    last.replace();
    const heard = one.order("Ravi", sell(100, 5, { ref: "b" }));
    expect((last.member.answer(two.member.standNow()) as Vote).why).toContain("is new");
    expect(last.member.stand().ok).toBe(false);
    last.hear(one);
    expect(last.member.ask()).toBeUndefined();
    last.hear(two);
    // Machine 2 knows term 2 since it stood, so an answer of the leader of term 1 is not good enough.
    expect(last.member.term()).toBe(2);
    expect(last.member.take(one.member.answer(last.member.ask() as AskEntries) as Entries)).toBe("lost");
    expect(heard.answer).toBeUndefined();
    expect(one.stand(two)).toBe(true);
    two.follow(one);
    last.hear(one, two);
    last.follow(one);
    expect([last.member.state().role, last.events()]).toEqual(["follower", one.events()]);
  });

  it("is no second disk for an order as long as it is new, and it is new until it has what the leader had at the beginning", () => {
    const [one, two, last] = three();
    last.replace();
    last.hear(one, two);
    const heard = one.order("Asha", buy(100, 5, { ref: "a" }));
    expect(last.member.take(one.member.answer(last.member.ask() as AskEntries) as Entries)).toBe("log");
    expect(last.member.take(one.member.answer(last.member.askLog()) as LogPiece)).toBe("again");
    const r = one.member.answer(last.member.ask() as AskEntries) as Extract<Entries, { kind: "entries" }>;
    expect(r.lines.length).toBeGreaterThan(1);
    last.member.take({ ...r, lines: r.lines.slice(0, 1) });
    expect(last.member.state().role).toBe("joining");
    const q = { ...(last.member.ask() as AskEntries), at: one.member.lastEntry() };
    expect(q.joined).toBe(false);
    one.member.answer(q);
    one.desk.settle();
    expect(heard.answer).toBeUndefined();
    last.follow(one);
    expect([last.member.state().role, heard.answer]).toEqual(["follower", isYes(2)]);
  });

  it("does not vote in a term in which the one before it may have voted", () => {
    const [one, two, last] = three();
    expect(last.member.answer(two.member.standNow())).toMatchObject({ yes: true });
    last.replace();
    last.hear(one, two);
    expect(JSON.parse(last.fs.read(`${M}/${MEMBER_NAME}`) as string)).toMatchObject({ term: 2, vote: "?", joined: false });
  });

  it("gets the events from the log if the journal does not go back that far, also after a crash in the middle (snapshots of its own, D86)", () => {
    const [one, two, last] = three(4);
    for (let k = 0; k < 60; k++) {
      one.order(k % 2 ? "Asha" : "Ravi", buy(90 + (k % 5), 1, { ref: `r${k}` }));
      two.ask(one);
      two.ask(one);
    }
    expect(one.member.state().last.i - (one.fs.read(`${M}/${JOURNAL_NAME}`) as string).split("\n").length).toBeGreaterThan(20);
    last.replace();
    last.hear(one, two);
    expect(last.member.take(one.member.answer(last.member.ask() as AskEntries) as Entries)).toBe("log");
    const piece = one.member.answer(last.member.askLog());
    if (piece.what !== "piece" || piece.lines === undefined) throw new Error("no piece");
    expect(last.member.take({ ...piece, lines: piece.lines.slice(0, 20) })).toBe("log");
    expect([last.ledger.last(), last.member.state().role, last.member.stand().ok]).toEqual([20, "joining", false]);
    last.restart();
    last.hear(one, two);
    last.follow(one);
    expect([last.member.state().role, last.events()]).toEqual(["follower", one.events()]);
    last.restart();
    expect([last.ledger.last(), last.member.state().role]).toEqual([one.ledger.last(), "follower"]);
  });
});

describe("a machine that was far behind", () => {
  /** Many orders, and machine 3 hears of them only now and then. */
  const uneven = (until: (one: Machine, last: Machine) => boolean): [Machine, Machine] => {
    const [one, two, last] = three(4);
    for (let k = 0; k < 200 && !until(one, last); k++) {
      one.order(k % 2 ? "Asha" : "Ravi", buy(90 + (k % 5), 1, { ref: `r${k}` }));
      two.ask(one);
      two.ask(one);
      if (k % 5 === 0) last.follow(one);
    }
    if (!until(one, last)) throw new Error("this never came about");
    return [one, last];
  };

  it("stays in the cluster if its own journal begins later than the one of the leader (B39)", () => {
    const base = (m: Machine): number => Number(/"i":(\d+)/.exec(m.fs.read(`${M}/${JOURNAL_NAME}`) as string)?.[1]);
    const [one, last] = uneven((a, b) => base(b) > base(a));
    expect(last.member.take(one.member.answer(last.member.askLog()) as LogPiece)).toBe("again");
    expect(last.member.quarantined()).toBeUndefined();
    last.follow(one);
    expect(last.events()).toEqual(one.events());
  });

  it("takes events only up to one that was changed on its way, and asks for it again", () => {
    const [one, two, last] = three(4);
    for (let k = 0; k < 60; k++) {
      one.order(k % 2 ? "Asha" : "Ravi", buy(90 + (k % 5), 1, { ref: `r${k}` }));
      two.ask(one);
      two.ask(one);
    }
    const before = last.ledger.last();
    const piece = one.member.answer(last.member.askLog());
    if (piece.what !== "piece" || piece.lines === undefined) throw new Error("no piece");
    const lines = piece.lines.map((l, k) => (k === 7 ? l.replace('"qty":1', '"qty":2') : l));
    expect([last.member.take({ ...piece, lines }), last.said.at(-1), last.ledger.last()]).toEqual(["log", "bad event", before + 7]);
    last.follow(one);
    expect(last.events()).toEqual(one.events());
  });

  it("may vote while it takes events from the leader, but not lead (B42)", () => {
    const [one, two, last] = three(4);
    for (let k = 0; k < 60; k++) {
      one.order(k % 2 ? "Asha" : "Ravi", buy(90 + (k % 5), 1, { ref: `r${k}` }));
      two.ask(one);
      two.ask(one);
    }
    expect(last.member.take(one.member.answer(last.member.ask() as AskEntries) as Entries)).toBe("log");
    const piece = one.member.answer(last.member.askLog());
    if (piece.what !== "piece" || piece.lines === undefined) throw new Error("no piece");
    last.member.take({ ...piece, lines: piece.lines.slice(0, 20) });
    two.replace();
    one.restart();
    // Machine 2 has burned, so it can't say any more what machine 1 may have promised it. The operator knows that nobody has touched that disk (D90).
    expect(one.member.stand()).toMatchObject({ ok: false, error: expect.stringContaining("has not heard from machine 2") });
    expect(one.member.trust()).toBeUndefined();
    expect(last.member.stand()).toMatchObject({ ok: false, error: expect.stringContaining("is not done") });
    expect(last.member.leadAlone([one.who(), two.who()])).toContain("is not done");
    expect(one.stand(last)).toBe(true);
    last.follow(one);
    expect([one.member.isReady(), last.events()]).toEqual([true, one.events()]);
  });
});

describe("a machine with another history", () => {
  const changed = (m: Machine, seq: number): void => {
    const lines = m.events();
    const body = (lines[seq - 1] as string).replace(/,"crc":"\w+"\}$/, "}").replace(/"qty":\d+/, '"qty":77');
    lines[seq - 1] = `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
    m.fs.create(`${M}/log.ndjson`);
    m.fs.append(`${M}/log.ndjson`, `${lines.join("\n")}\n`);
    m.fs.fsync(`${M}/log.ndjson`);
    for (const f of m.fs.list(M)) if (/^(snap|log\.mark)/.test(f)) m.fs.remove(`${M}/${f}`);
    m.fs.fsyncDir(M);
  };

  it("does not start if its journal knows better, and stops for good if the state hashes differ", () => {
    const [one, two, last] = three(2);
    for (let k = 0; k < 30; k++) {
      one.order(k % 2 ? "Asha" : "Ravi", buy(90 + (k % 5), 1, { ref: `r${k}` }));
      for (const m of [two, last, two, last]) m.ask(one);
    }
    changed(two, two.ledger.last());
    expect(() => two.restart()).toThrow(/is another one in the market of m than in its journal/);
    changed(last, 5); // the journal does not go back that far any more
    last.restart();
    for (let k = 30; k < 60; k++) {
      one.order(k % 2 ? "Asha" : "Ravi", buy(90 + (k % 5), 1, { ref: `r${k}` }));
      if (last.member.quarantined() !== undefined) break;
      last.ask(one);
      last.ask(one);
    }
    expect(last.member.quarantined()).toMatch(/^after event 50 its state hash is /);
    expect(last.fs.read(`${M}/${MEMBER_NAME}`)).toContain('"quarantine":"after event 50'); // at once, and not with the next vote
    expect([last.member.ask(), last.member.stand().ok, last.member.state().role]).toEqual([undefined, false, "quarantined"]);
    expect((last.member.answer({ ...one.member.hello(), term: 9, what: "vote", last: { i: 999, t: 9 }, pre: false }) as Vote).yes).toBe(false);
    last.restart();
    expect(last.member.state().role).toBe("quarantined");
  });

  it("can't start at all if a part of what it needs is missing or from another place", () => {
    const open = (m: Machine, more: object = {}) => () => Member.open({ fs: m.fs, dir: M, ledger: m.ledger, node: m.nr, cluster: "test", makeId: () => "x", ...more });
    const [, two] = three();
    expect(open(two, { node: 3 })).toThrow("belongs to machine 2");
    expect(open(two, { cluster: "other" })).toThrow("of the cluster test");
    expect(open(two, { first: true })).toThrow("is in a cluster already");
    two.fs.remove(`${M}/${MEMBER_NAME}`);
    expect(open(two)).toThrow("does not know any more what it has promised");
    two.fs.remove(`${M}/${JOURNAL_NAME}`);
    expect(open(two)).toThrow("never was in this cluster");
  });
});

describe("the first leader", () => {
  it("may lead without a vote only if both others say that they are new", () => {
    const [one, two, last] = three();
    one.restart();
    expect(one.member.leadAlone([two.who(), last.who()])).toContain("both others have to answer, and to say that they are new");
    two.replace();
    expect(one.member.leadAlone([two.who()])).toContain("both others");
    expect(one.member.leadAlone([two.who(), last.who()])).toContain("both others");
    last.replace();
    expect(one.member.leadAlone([two.who(), last.who()])).toBeUndefined();
    expect(one.member.isLeader()).toBe(true);
    expect(two.member.leadAlone([one.who(), last.who()])).toContain("is new and does not have everything");
  });
});
