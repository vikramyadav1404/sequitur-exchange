// One machine among others that do not answer, that break, or that say something wrong (D83 to D85). Whatever they do: it must never lead because of
// that, or tell anybody that an order is confirmed.

import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { newCluster, type ClusterConfig } from "../../src/cluster/config.js";
import { encodeEntry } from "../../src/cluster/journal.js";
import { PeerLinks } from "../../src/cluster/link.js";
import { NODES, type Question } from "../../src/cluster/member.js";
import { ALONE_MS } from "../../src/cluster/runner.js";
import { asha, cluster, signIn } from "../support/cluster.js";
import { buy } from "../support/server.js";

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const notConfirmed = { ok: false, why: "not confirmed", error: expect.stringMatching(/again with the same ref$/) };

describe("a machine whose others are silent, broken or wrong", () => {
  it("takes orders as long as they ask, however long ago the election was, and does not call confirmed what is only on its own disk", async () => {
    const { start, three, errors, operator } = await cluster();
    const [one, two, last] = await three();
    const { asha, proof } = await signIn(one);
    await pause(ALONE_MS + 500);
    expect(await one.runner.desk.submit(asha, buy(100, 1, { ref: "a" }), proof)).toEqual({ ok: true, value: 2 });
    expect((one.runner as unknown as { sleeping: Set<unknown> }).sleeping.size).toBeLessThan(5); // only those who still wait
    two.runner.close();
    last.runner.close();
    expect(await Promise.all([one.runner.desk.submit(asha, buy(100, 2, { ref: "b" }), proof), one.runner.desk.revoke(asha, proof)])).toEqual([notConfirmed, notConfirmed]);
    expect([one.market.last(), one.market.who(proof.token)]).toEqual([2, asha]);
    // By now it knows that it is alone, and takes nothing more.
    const alone = { ok: false, why: "no leader", error: expect.stringContaining("the leader can't reach any other machine") };
    expect(await Promise.all([one.runner.desk.submit(asha, buy(100, 3, { ref: "c" }), proof), one.runner.desk.revoke(asha, proof)])).toEqual([alone, alone]);
    // With one of them back, what was written down counts after all: once, and without "c". But only when it is known that this is no old disk (D90).
    const back = start(2);
    await expect.poll(() => back.member.lastEntry(), { timeout: 10_000 }).toEqual(one.member.lastEntry());
    expect([back.member.state().waitsFor, one.market.who(proof.token), one.market.last()]).toEqual([[3], asha, 2]);
    expect(await operator.ask(2, "/trust", {}, 2_000)).toMatchObject({ state: { role: "follower" } });
    await expect.poll(() => one.market.who(proof.token), { timeout: 10_000 }).toBeUndefined();
    expect(await one.runner.desk.submit(asha, buy(100, 2, { ref: "b" }), proof)).toEqual({ ok: true, value: 3 });
    expect([one.market.last(), errors]).toEqual([3, []]);
  });

  it("gets votes only from the machines that give them, begins nothing that it can't win, and says why", async () => {
    const { lead, three, play } = await cluster();
    const [one, two, last] = await three();
    one.runner.close();
    two.runner.close();
    const hello = { 1: one.member.hello(), 2: two.member.hello() };
    const other = { 1: 2, 2: 1 } as const;
    let says: (nr: 1 | 2, pre: boolean) => object | Promise<never> = () => ({});
    for (const nr of [1, 2] as const) {
      await play(nr, async (q: Question) => {
        if (q.what !== "vote") throw new Error("nothing to say");
        return { ...hello[nr], term: q.pre ? q.term - 1 : q.term, what: "voted", pre: q.pre, yes: true, why: "", ...(await says(nr, q.pre)) };
      });
    }
    const no = (nr: number) => ({ yes: false, why: `machine ${nr} is against it` });
    const both = expect.arrayContaining([no(1).why, no(2).why]);
    says = no;
    expect(await lead(3)).toMatchObject({ leader: false, ready: false, why: both, state: { term: 1 } }); // the term is still the old one
    says = (nr) => ({ from: other[nr] });
    expect(await lead(3)).toMatchObject({ leader: false, why: [], state: { term: 1 } });
    says = (nr, pre) => (pre ? {} : no(nr));
    expect(await lead(3)).toMatchObject({ leader: false, why: both, state: { term: 2 } });
    says = (nr, pre) => (pre ? {} : { from: other[nr] });
    expect(await lead(3)).toMatchObject({ leader: false, why: [], state: { term: 3 } });
    // One vote is enough, and nobody waits for the other one. But nobody follows, so it can't take orders.
    says = (nr) => (nr === 1 ? {} : new Promise<never>(() => {}));
    const begun = performance.now();
    expect(await lead(3)).toMatchObject({ leader: true, ready: false, state: { term: 4, role: "leader" } });
    expect(performance.now() - begun).toBeLessThan(8_000);
    expect(await last.runner.desk.submit(asha, buy(100, 1), { token: "", operator: false })).toMatchObject({ ok: false, why: "no leader" });
  });

  it("believes nobody who speaks for somebody else", async () => {
    const { three, play, said } = await cluster();
    const [one, two, last] = await three();
    one.runner.close();
    two.runner.close();
    const machines = { 1: one.member, 2: two.member };
    const before = last.member.lastEntry();
    let from: 1 | 2 = 1;
    let asked = 0;
    await play(2, (q: Question) => {
      if (q.what === "who") return { ...machines[from].hello(), term: 9, what: "is", state: { ...machines[from].state(), term: 9, role: "leader", leader: from } };
      if (q.what !== "entries") throw new Error("nothing to say");
      asked++;
      return { ...machines[1].hello(), term: 9, what: "next", nr: q.nr, kind: "entries", at: q.at, lines: [encodeEntry({ i: q.at.i + 1, t: 9, kind: "begin", text: "1" })], commit: q.commit, whole: 0, check: undefined };
    });
    await pause(1_500);
    expect([last.member.term(), last.member.leaderNow(), asked]).toEqual([1, undefined, 0]); // machine 2 says that machine 1 leads
    from = 2; // it leads itself, but its entries are in the name of machine 1
    await expect.poll(() => asked, { timeout: 5_000 }).toBeGreaterThan(1);
    expect(last.member.lastEntry()).toEqual(before);
    expect(said).toContain("3 the leader does not answer");
  });

  it("says that there is no leader, or that it is not known if an order is confirmed, but never that it is", async () => {
    const { start, said } = await cluster();
    const nobody = { ok: false, why: "no leader", error: "no machine leads now. The operator has to choose one" };
    const { desk } = start(2).runner;
    const none = { token: "x", operator: false };
    expect(await Promise.all([desk.submit(asha, buy(100, 1), none), desk.join("Asha", undefined), desk.revoke(asha, none)])).toEqual([nobody, nobody, nobody]);
    await expect.poll(() => said, { timeout: 5_000 }).toContain("2 no leader");

    const { three } = await cluster();
    const [one, two] = await three();
    const { asha: her, proof } = await signIn(two);
    const broken = vi.spyOn(one.market, "who").mockImplementation(() => {
      throw new Error("broken");
    });
    expect(await two.runner.desk.submit(her, buy(100, 1, { ref: "a" }), proof)).toEqual({ ...notConfirmed, error: expect.stringContaining("the leader does not answer") });
    broken.mockRestore();
    const begun = performance.now();
    expect(await two.runner.desk.submit(her, buy(100, 1, { ref: "a" }), proof)).toEqual({ ok: true, value: 2 });
    expect([two.market.last(), performance.now() - begun < 1_500]).toEqual([2, true]); // it waits for the event, and not longer
    // If the event did not get here, the sender would hear all the same that it is confirmed, two seconds later.
    vi.spyOn(two.ledger, "last").mockReturnValue(2);
    expect(await two.runner.desk.submit(her, buy(100, 1, { ref: "b" }), proof)).toEqual({ ok: true, value: 3 });
  });

  it("leaves a leader that is frozen as soon as there is another one; and the old one finds out by itself", async () => {
    const { lead, three, errors } = await cluster();
    const [one, two, last] = await three();
    (one.runner as unknown as { answer: () => Promise<never> }).answer = () => new Promise(() => {}); // it takes every question and never says anything
    await pause(1_200); // the questions that it had already are answered
    const begun = performance.now();
    expect(await lead(2)).toMatchObject({ leader: true, ready: true });
    expect(performance.now() - begun).toBeLessThan(3_000);
    expect(last.member.leaderNow()).toBe(2);
    await expect.poll(() => [one.member.isLeader(), one.member.leaderNow()], { timeout: 10_000 }).toEqual([false, 2]);
    await expect.poll(() => one.member.committedTo(), { timeout: 5_000 }).toBe(two.member.committedTo());
    expect(errors).toEqual([]);
  });

  it("tells its operator once that somebody without a key is at the door", async () => {
    const { all, start, said, operator } = await cluster();
    start(1, true);
    const nodes = (all["1"] as ClusterConfig).nodes;
    const stranger = new PeerLinks(newCluster(NODES.map((n) => nodes[n]), (n) => randomBytes(n).toString("hex"))["2"] as ClusterConfig);
    for (let i = 0; i < 3; i++) await expect(stranger.ask(1, "/state", {}, 2_000)).rejects.toThrow();
    stranger.close();
    expect(await operator.ask(1, "/state", {}, 2_000)).toMatchObject({ node: 1 });
    expect(said.filter((s) => s === "1 refused a connection")).toHaveLength(1);
  });
});
