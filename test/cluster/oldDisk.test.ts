// A machine whose directory is an old copy (D90). It has forgotten votes and entries that the others have counted, and nothing on its own disk says
// so. Until D90 the guide said "never do this", and whoever did it could lose confirmed orders without a word.

import { describe, expect, it, vi } from "vitest";
import { MEMBER_NAME, type AskEntries, type NodeNr, type Vote } from "../../src/cluster/member.js";
import type { MemoryFileSystem } from "../../src/storage/fs.js";
import { ASK_MS, cluster, signIn } from "../support/cluster.js";
import { M, three, type Machine } from "../support/machines.js";
import { buy } from "../support/server.js";

/** Somebody puts `copy` in the place of its directory, and it starts. */
const comesBack = (m: Machine, copy: MemoryFileSystem): void => {
  m.fs = copy;
  m.start();
};
const refs = (m: Machine): string[] => m.events().flatMap((line) => /"ref":"(\w+)"/.exec(line)?.[1] ?? []);
const vote = (m: Machine): unknown => (JSON.parse(m.fs.read(`${M}/${MEMBER_NAME}`) as string) as { vote?: string }).vote;

/** Machine 1 has confirmed Asha's order with the help of machine 2. Machine 3 was cut off, and an old copy of machine 2 comes back. */
function oneOrder() {
  const [one, two, last] = three();
  const copy = two.fs.copy();
  const heard = one.order("Asha", buy(100, 5, { ref: "a" }));
  two.ask(one);
  two.ask(one);
  expect([heard.answer, refs(last)]).toEqual([{ ok: true, value: 2 }, []]);
  comesBack(two, copy);
  return { one, two, last };
}

describe("a machine that comes back with an old disk", () => {
  it("does not count before both others have answered: nobody leads with its vote who does not have what it had confirmed", () => {
    const { one, two, last } = oneOrder();
    expect(two.member.state()).toMatchObject({ role: "unsure", waitsFor: [1, 3] });
    expect(last.stand(two)).toBe(false);
    two.hear(last); // this one can't know what machine 2 has done for machine 1
    expect(two.member.state()).toMatchObject({ role: "unsure", waitsFor: [1] });
    expect(last.stand(two)).toBe(false);
    expect(two.member.stand()).toMatchObject({ ok: false, error: expect.stringContaining("has not heard from machine 1 since then") });
    two.hear(one);
    // Now it knows that there was more, and it still does not vote for less.
    expect(two.member.state()).toMatchObject({ role: "follower", less: one.member.lastEntry() });
    expect(last.stand(two)).toBe(false);
    expect(two.member.answer({ ...last.member.hello(), what: "vote", term: last.member.term() + 1, last: last.member.lastEntry(), pre: true })).toMatchObject({ yes: false, why: expect.stringContaining("machine 2 knows of more") });
    expect(two.member.stand()).toMatchObject({ ok: false, error: expect.stringContaining("has less than another machine had") });
    expect(() => two.member.standNow()).toThrow("may not stand");
    // Whoever has it can lead, and brings it back everywhere.
    one.member.takeWho(last.who());
    expect(one.stand(two)).toBe(true);
    for (const m of [two, last, two, last]) m.follow(one);
    expect([one, two, last].map(refs)).toEqual([["a"], ["a"], ["a"]]);
    expect(two.member.state().less).toBeUndefined();
  });

  it("does not vote a second time in a term in which it has voted before", () => {
    const [one, two, last] = three();
    const copy = two.fs.copy();
    expect(last.stand(two)).toBe(true); // term 2
    comesBack(two, copy);
    expect([two.member.term(), vote(two)]).toEqual([1, "?"]); // it has joined in term 1
    two.hear(one, last);
    expect([two.member.term(), vote(two)]).toEqual([2, "?"]);
    expect(one.stand(two)).toBe(false); // term 2, too: it has not heard of machine 3
    expect([one.member.isLeader(), last.member.isLeader()]).toEqual([false, true]);
  });

  it("does not help an old leader to confirm something, as long as it has not heard from the other one", () => {
    const [one, two, last] = three();
    const copy = two.fs.copy();
    expect(last.stand(two)).toBe(true);
    two.follow(last);
    const right = last.order("Asha", buy(100, 1, { ref: "right" }));
    two.follow(last);
    expect(right.answer).toEqual({ ok: true, value: 2 });
    // Machine 1 still thinks that it leads in term 1, and machine 2 does not know better any more.
    comesBack(two, copy);
    two.hear(one);
    const wrong = one.order("Ravi", buy(90, 1, { ref: "wrong" }));
    two.follow(one);
    expect([two.member.lastEntry(), one.member.state().others]).toEqual([one.member.lastEntry(), expect.arrayContaining([{ node: 2, has: 0, joined: false }])]);
    expect(wrong.answer).toBeUndefined();
    two.hear(last);
    two.follow(last);
    expect([refs(two), wrong.answer]).toEqual([["right"], undefined]);
  });

  it("that has led itself learns from the others what it had confirmed", () => {
    const [one, two, last] = three();
    const copy = one.fs.copy();
    const heard = one.order("Asha", buy(100, 5, { ref: "a" }));
    two.ask(one);
    two.ask(one);
    expect(heard.answer).toEqual({ ok: true, value: 2 });
    comesBack(one, copy);
    one.hear(two, last);
    expect([one.member.state().less, last.stand(one), one.member.stand().ok]).toEqual([two.member.lastEntry(), false, false]);
    expect(two.stand(one)).toBe(true);
    one.follow(two);
    expect(refs(one)).toEqual(["a"]);
  });
});

describe("a machine that has started again", () => {
  it("counts by itself as soon as both others have answered, with everything that is on its disk; what it had said before the start has to be said again", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "a" }));
    two.follow(one);
    const has = one.member.state().others[0]?.has;
    two.fs.crash();
    two.start();
    const q = two.member.ask() as AskEntries;
    expect([q.joined, two.member.isSure()]).toEqual([false, false]);
    one.member.answer(q);
    expect(one.member.state().others[0]).toEqual({ node: 2, has: 0, joined: false });
    two.hear(one, last);
    two.follow(one);
    expect([one.member.state().others[0], two.member.state().role]).toEqual([{ node: 2, has, joined: true }, "follower"]);
    expect(two.lines.at(-1)).toMatchObject({ what: "sure" });
  });

  it("after a power cut of all three they tell each other, also those who are unsure themselves", () => {
    const all = three();
    const [one, two, last] = all;
    one.order("Asha", buy(100, 5, { ref: "a" }));
    two.follow(one);
    for (const m of all) (m.fs.crash(), m.start());
    expect(all.map((m) => m.member.state().role)).toEqual(["unsure", "unsure", "unsure"]);
    for (const m of all) m.hear(...m.others);
    expect(all.map((m) => m.member.isSure())).toEqual([true, true, true]);
    expect(last.member.stand()).toMatchObject({ ok: false, error: expect.stringContaining("has less than another machine had") });
    expect(two.stand(last)).toBe(true);
    last.follow(two);
    expect(refs(last)).toEqual(["a"]);
  });

  it("does not take the word of a new machine, of one in quarantine, or an answer to a question from before the start", () => {
    const [one, two, last] = three();
    const early = last.member.answer(two.member.askWho());
    two.fs.crash();
    two.start();
    two.member.takeWho(early as never);
    expect(two.member.state().waitsFor).toEqual([1, 3]);
    const now = last.member.answer(two.member.askWho()) as { state: object };
    for (const role of ["joining", "quarantined"]) two.member.takeWho({ ...now, state: { ...now.state, role } } as never);
    expect(two.member.state().waitsFor).toEqual([1, 3]);
    two.member.takeWho(now as never);
    expect(two.member.state().waitsFor).toEqual([1]);
    const { nr: _, ...older } = one.member.answer(two.member.askWho()) as { nr?: string }; // a version before D90
    two.member.takeWho(older as never);
    expect(two.member.isSure()).toBe(true);
  });

  it("a vote that it can still read stays the same, and one that it can't is none in this term", () => {
    const [one, two, last] = three();
    expect(last.stand(two)).toBe(true);
    two.restart();
    expect(vote(two)).toBe(last.member.hello().id);
    const again = { ...last.member.hello(), what: "vote", last: last.member.lastEntry(), pre: false } as const;
    expect(two.member.answer(again)).toMatchObject({ yes: true });
    one.restart();
    expect([one.member.term(), vote(one)]).toEqual([2, "?"]);
    expect((one.member.answer(again) as Vote).yes).toBe(false);
  });
});

describe("the word of the operator", () => {
  it("is needed when another machine is gone for good, and then everything goes on", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "a" }));
    two.follow(one);
    last.replace(); // it has burned
    for (const m of [one, two]) m.restart();
    expect([one, two].map((m) => m.member.state().waitsFor)).toEqual([[3], [3]]);
    expect(one.member.stand()).toMatchObject({ ok: false, error: expect.stringContaining("npm run cluster -- trust 1") });
    for (const m of [one, two]) expect([m.member.trust(), m.member.state().role]).toEqual([undefined, "follower"]);
    expect(one.stand(two)).toBe(true);
    last.hear(one, two);
    for (const m of [two, last, two, last]) m.follow(one);
    expect([two, last].map(refs)).toEqual([["a"], ["a"]]);
  });

  it("also lets a machine vote when nobody has any more what it has heard of", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "never" }));
    two.restart();
    expect(two.member.state().less).toEqual(one.member.lastEntry());
    one.replace();
    expect(last.stand(two)).toBe(false);
    expect([two.member.trust(), two.member.state().less]).toEqual([undefined, undefined]);
    expect(two.lines.at(-1)).toMatchObject({ what: "trusted", without: [] });
    expect(last.stand(two)).toBe(true);
  });

  it("is not needed for the last machine after two have burned: `--alone` says as much", () => {
    const [one, two, last] = three();
    one.order("Asha", buy(100, 5, { ref: "a" }));
    two.follow(one);
    for (const m of [two, last]) m.replace();
    one.restart();
    expect(one.member.state()).toMatchObject({ role: "unsure", waitsFor: [2, 3] });
    expect(one.member.leadAlone([two.who(), last.who()])).toBeUndefined();
    expect([one.member.isLeader(), refs(one)]).toEqual([true, ["a"]]);
  });

  it("changes nothing for a machine that is sure, and helps neither a new one nor one in quarantine", () => {
    const [one, two, last] = three();
    const before = JSON.stringify([two.member.state(), two.fs.read(`${M}/${MEMBER_NAME}`), two.lines]);
    expect(two.member.trust()).toBeUndefined();
    expect(JSON.stringify([two.member.state(), two.fs.read(`${M}/${MEMBER_NAME}`), two.lines])).toBe(before);
    last.replace();
    expect(last.member.trust()).toContain("is new and does not have everything yet");
    const saved = JSON.parse(two.fs.read(`${M}/${MEMBER_NAME}`) as string) as object;
    two.fs.create(`${M}/${MEMBER_NAME}`);
    two.fs.append(`${M}/${MEMBER_NAME}`, JSON.stringify({ ...saved, quarantine: "a test" }));
    two.start();
    two.hear(one, last);
    expect([two.member.trust(), two.member.state().role]).toEqual([expect.stringContaining("is in quarantine"), "quarantined"]);
  });
});

describe("with real connections", () => {
  it("a machine that waits for one that was only off finds it when it comes back, while it already follows the leader", async () => {
    const { three: all, start } = await cluster();
    const [one, two, last] = await all();
    last.runner.close();
    two.runner.close();
    const back = start(2 as NodeNr);
    // Machine 2 knows who leads a moment before it asks for entries, and machine 1 hears of the new start with that question. A busy computer can look just in between.
    const now = () => [back.member.leaderNow(), back.member.state().waitsFor, one.member.state().others.find((o) => o.node === 2)?.joined];
    await expect.poll(now).toEqual([1, [3], false]);
    const asked = one.runner.figures().behind;
    const questions = vi.spyOn(one.member, "answer");
    await expect.poll(() => new Set(questions.mock.calls.flatMap(([q]) => (q.from === 2 && q.what === "entries" ? [q.nr] : []))).size).toBeGreaterThan(2); // more of them have come by now
    expect([...now(), one.runner.figures().behind]).toEqual([1, [3], false, asked]); // and what it says does not count, however often it says it
    start(3 as NodeNr);
    await expect.poll(() => [back.member.state().role, one.member.state().others.every((o) => o.joined)]).toEqual(["follower", true]);
  });

  it("an old copy finds out by itself what it does not know, and the market goes on without a word of the operator", async () => {
    const { three: all, start, disks, operator } = await cluster();
    const [one, two] = await all();
    const copy = (disks[1] as MemoryFileSystem).copy();
    const { asha, proof } = await signIn(one);
    expect(await one.runner.desk.submit(asha, buy(100, 1, { ref: "a" }), proof)).toEqual({ ok: true, value: 2 });
    two.runner.close();
    disks[1] = copy;
    const back = start(2 as NodeNr);
    expect(back.member.state().role).toBe("unsure");
    await expect.poll(() => back.member.state()).toMatchObject({ role: "follower", events: 2 });
    await expect.poll(() => one.member.state().others.find((o) => o.node === 2)?.joined).toBe(true);
    expect(await operator.ask(2, "/trust", {}, ASK_MS)).toMatchObject({ state: { role: "follower" } });
    expect(await one.runner.desk.submit(asha, buy(100, 2, { ref: "b" }), proof)).toEqual({ ok: true, value: 3 });
  });
});
