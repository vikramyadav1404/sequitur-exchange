// Three machines with real connections (D83 to D85), in one process: the desk of every machine, the operator's calls, and what is refused.
// Real processes with networks and disks of their own were tried by hand; docs/cluster.md says how.

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ClusterConfig } from "../../src/cluster/config.js";
import { listenForPeers } from "../../src/cluster/link.js";
import { MarketLedger } from "../../src/cluster/marketLedger.js";
import { Member, type Question, type State } from "../../src/cluster/member.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { Runner } from "../../src/cluster/runner.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { cluster, signIn } from "../support/cluster.js";
import { buy } from "../support/server.js";

describe("three machines with real connections", () => {
  it("begin, take orders at every machine, change the leader, and refuse what is not allowed", async () => {
    const { errors, start, operator, lead, as } = await cluster();
    const [one, two, last] = [start(1, true), start(2), start(3)];
    expect(await lead(2, true)).toMatchObject({ leader: false, why: [expect.stringContaining("is new")] });
    await expect.poll(() => lead(1, true).then((r) => r.ready || r.why), { timeout: 10_000 }).toEqual(expect.anything());
    await expect.poll(() => [one, two, last].map((m) => m.member.state().role), { timeout: 10_000 }).toEqual(["leader", "follower", "follower"]);

    // Somebody signs in at machine 2 and trades at all three.
    const joined = await two.runner.desk.join("Asha", undefined);
    if (!joined.ok) throw new Error(joined.error);
    const { token } = joined.value;
    const asha = joined.value.participant as ParticipantId;
    const proof = { token, operator: false };
    for (const [k, m] of [one, two, last].entries()) {
      m.market.who(token);
      expect(await m.runner.desk.submit(asha, buy(100, 1 + k, { ref: `a${k}` }), proof)).toEqual({ ok: true, value: k + 2 });
      expect(m.market.last()).toBeGreaterThanOrEqual(k + 2);
    }
    expect(await last.runner.desk.submit(asha, buy(100, 1, { ref: "a0" }), proof)).toEqual({ ok: true, value: 2 });
    // The leader looks at the token itself, so another machine can't send an order for anybody who did not sign in.
    expect(await two.runner.desk.submit("Ravi" as ParticipantId, buy(100, 1, { ref: "x" }), { token: "x", operator: false })).toMatchObject({ ok: false, why: "not signed in" });
    expect(await two.runner.desk.submit("Ravi" as ParticipantId, buy(100, 1, { ref: "x" }), proof)).toMatchObject({ ok: false, why: "not signed in" });

    // Only the operator can ask for a leader, nobody can speak for another machine, and only questions are questions.
    const links = as(2);
    const hello = two.member.hello();
    await expect(links.ask(1, "/lead", {}, 2_000)).rejects.toThrow("nothing at this address");
    await expect(links.ask(1, "/member", { ...hello, from: 3, what: "who" }, 2_000)).rejects.toThrow("not a question of this machine");
    await expect(links.ask(1, "/member", { ...hello, what: "entries", nr: "1", at: { i: -1, t: 0 }, commit: 0, joined: true }, 2_000)).rejects.toThrow("not a question");
    await expect(operator.ask(1, "/member", { ...hello, what: "who" }, 2_000)).rejects.toThrow("the operator can't ask for this");

    // Another leader. The old one is told, and the same command still counts once.
    expect(await lead(3)).toMatchObject({ leader: true, ready: true });
    await expect.poll(() => one.member.state().role, { timeout: 10_000 }).toBe("follower");
    await expect.poll(() => one.runner.desk.submit(asha, buy(100, 2, { ref: "a1" }), proof), { timeout: 10_000 }).toEqual({ ok: true, value: 3 });
    expect(((await operator.ask(1, "/state", {}, 2_000)) as State).term).toBe(2);

    // Without the two others nothing is confirmed any more, and that is said.
    one.runner.close();
    two.runner.close();
    await expect.poll(() => last.runner.desk.submit(asha, buy(100, 9, { ref: "z" }), proof), { timeout: 20_000 }).toMatchObject({ ok: false, why: "no leader", error: expect.stringContaining("can't reach any other machine") });
    expect(errors).toEqual([]);
    expect(two.market.last()).toBe(4);
  });
});

describe("whether a machine can take orders (D93)", () => {
  it("follows from who leads and who can be reached, and its numbers say how far the others are", async () => {
    const { lead, start, errors } = await cluster();
    const machines = [start(1, true), start(2), start(3)] as const;
    const [one, two, last] = machines;
    const why = () => machines.map((m) => m.runner.notReady());
    expect(why()).toEqual(["no machine leads", "no machine leads", "no machine leads"]);
    await expect.poll(() => lead(1, true).then((r) => r.ready), { timeout: 10_000 }).toBe(true);
    await expect.poll(why, { timeout: 10_000 }).toEqual([undefined, undefined, undefined]); // the ones that follow hand the orders on
    const { asha, proof } = await signIn(two);
    for (let k = 1; k <= 3; k++) expect((await last.runner.desk.submit(asha, buy(100, k), proof)).ok).toBe(true);
    await expect.poll(() => one.runner.figures().behind, { timeout: 5_000 }).toEqual([{ machine: 2, entries: 0 }, { machine: 3, entries: 0 }]);
    const { role, leader, term, entries, confirmed, waiting } = one.runner.figures();
    expect([role, leader, term, confirmed === entries, waiting]).toEqual(["leader", 1, 1, true, 0]);
    expect(two.runner.figures()).toMatchObject({ role: "follower", leader: 1, term: 1, entries, behind: [], waiting: 0 });

    last.runner.close(); // two are enough
    for (let k = 1; k <= 3; k++) expect((await two.runner.desk.submit(asha, buy(101, k), proof)).ok).toBe(true);
    expect([one.runner.notReady(), one.runner.figures().behind[1]]).toEqual([undefined, { machine: 3, entries: 3 }]);
    // For a moment after its election a leader does not know yet what the ones before it have confirmed.
    const justBegun = { o: { member: { isLeader: () => true, isReady: () => false } }, isAlone: () => false };
    expect(Runner.prototype.notReady.call(justBegun as never)).toBe("the leader has just begun");
    two.runner.close(); // one is not
    await expect.poll(() => one.runner.notReady(), { timeout: 10_000 }).toBe("the leader can't reach any other machine");
    expect(errors).toEqual([]);
  });
});

describe("a machine at work", () => {
  it("says what it is, what it does, and why it can't lead", async () => {
    const { lead, three, said, operator, start } = await cluster();
    const [one, two, last] = await three();
    expect([one, two].map((m) => m.runner.status())).toEqual([{ machine: 1, role: "leader", leader: 1, term: 1 }, { machine: 2, role: "follower", leader: 1, term: 1 }]);
    expect(await operator.ask(3, "/state", {}, 2_000)).toEqual(last.member.state());
    expect(await lead(1)).toEqual({ leader: true, ready: true, why: ["this machine is the leader already"], state: one.member.state() });
    expect(await lead(2, true)).toMatchObject({ leader: false, ready: false, why: [expect.stringContaining("both others have to answer, and to say that they are new")] });
    // Machine 3 was away while something happened. The others have more, and say so.
    last.runner.close();
    const { asha, proof } = await signIn(one);
    expect((await one.runner.desk.submit(asha, buy(100, 1), proof)).ok).toBe(true);
    one.runner.close();
    two.runner.close();
    const again = [start(1), start(2)] as const;
    expect(again.map((m) => m.runner.status().leader)).toEqual([null, null]);
    // Machine 3 is not there, and both others have started again: only the operator can say that nobody has put an old disk into them (D90).
    const unsure = "has started again and has not heard from machine 3";
    await expect.poll(() => again.map((m) => m.member.state().waitsFor), { timeout: 5_000 }).toEqual([[3], [3]]);
    expect(await lead(1)).toMatchObject({ leader: false, why: [expect.stringContaining(`machine 1 ${unsure}`)] });
    expect(await operator.ask(1, "/trust", {}, 2_000)).toMatchObject({ state: { role: "follower" } });
    expect(await lead(1)).toMatchObject({ leader: false, why: expect.arrayContaining([expect.stringContaining(`machine 2 ${unsure}`)]) });
    expect(await operator.ask(2, "/trust", {}, 2_000)).toMatchObject({ state: { role: "follower" } });
    const gone = await lead(1);
    expect(gone).toMatchObject({ leader: true, ready: true, why: [expect.stringContaining("ECONNREFUSED"), expect.stringContaining("ECONNREFUSED")] }); // machine 3 is not there, and one vote is enough
    await expect.poll(() => said, { timeout: 5_000 }).toContain("2 follows");
    again[0].runner.close();
    for (const what of ["1 asked to lead", "1 ready", "2 the leader does not answer", "2 no leader"]) await expect.poll(() => said, { timeout: 5_000 }).toContain(what);
    await expect.poll(() => again[1].runner.status().leader, { timeout: 5_000 }).toBeNull();
    expect(said.filter((s) => s === "1 refused a connection")).toEqual([]);
  });

  it("does not become the leader with less than the others", async () => {
    const { lead, three, start } = await cluster();
    const [one, , last] = await three();
    last.runner.close();
    const { asha, proof } = await signIn(one);
    expect((await one.runner.desk.submit(asha, buy(100, 1), proof)).ok).toBe(true);
    const behind = start(3);
    behind.member.lose();
    // It does not even ask before it has heard from the others and has caught up (D90), and if it did, nobody would vote for it.
    expect(behind.member.stand()).toMatchObject({ ok: false, error: expect.stringContaining("machine 3 has started again") });
    const answers = [1, 2].map((n) => one.member.answer({ ...behind.member.hello(), what: "vote", term: behind.member.term() + n, last: { i: 2, t: 1 }, pre: true }) as { yes: boolean; why: string });
    expect(answers.every((a) => !a.yes && a.why.includes("machine 1 has more"))).toBe(true);
    await expect.poll(() => behind.ledger.last(), { timeout: 5_000 }).toBe(2);
    expect(await lead(3)).toMatchObject({ leader: true, ready: true });
  });

  it("keeps a question without news until there is news, or for a second", async () => {
    const { all, start, lead, as } = await cluster();
    const [one, last] = [start(1, true), start(3)];
    // Machine 2 is only what this test says in its name.
    const fs = new MemoryFileSystem();
    const ledger = MarketLedger.open({ fs, dir: "m", clock: { now: () => 0 }, makeKey: () => "key" });
    const two = Member.open({ fs, dir: "m", ledger, node: 2, cluster: (all["2"] as ClusterConfig).cluster, makeId: () => randomBytes(4).toString("hex") });
    const links = as(2);
    const heard: string[] = [];
    const silent = listenForPeers(all["2"] as ClusterConfig, async (from, _, q) => (heard.push(`${from} ${(q as Question).what}`), two.answer(q as Question)), () => {});
    silent.listen((all["2"] as ClusterConfig).nodes[2].port, "127.0.0.1");
    expect(await lead(1, true).then((r) => r.leader)).toBe(true);
    await expect.poll(() => last.member.state().role, { timeout: 10_000 }).toBe("follower");
    const { asha, proof } = await signIn(one);
    await expect.poll(() => [one.market.last(), one.member.committedTo()], { timeout: 5_000 }).toEqual([1, one.member.lastEntry().i]);
    const at = one.member.lastEntry();
    const question = () => ({ ...two.hello(), term: 1, what: "entries", nr: "n", at, commit: one.member.committedTo(), joined: true });
    heard.length = 0;
    const begun = performance.now();
    expect(await links.ask(1, "/member", question(), 5_000)).toMatchObject({ kind: "entries", lines: [], commit: one.member.committedTo() });
    expect(performance.now() - begun).toBeGreaterThan(900);
    expect(heard).toEqual([]); // a leader who has followers asks nobody, and they ask only him
    const waits = links.ask(1, "/member", question(), 5_000);
    await new Promise((done) => setTimeout(done, 100));
    const before = performance.now();
    void one.runner.desk.submit(asha, buy(100, 1), proof);
    const news = (await waits) as { lines: string[] };
    expect([news.lines.length > 0, performance.now() - before < 700]).toEqual([true, true]);
    silent.close();
  });

  it("answers only questions that are ones", async () => {
    const { three, as, errors } = await cluster();
    const [one, two] = await three();
    const links = as(2);
    const h = two.member.hello();
    const at = { i: 1, t: 0 };
    const vote = { ...h, what: "vote", last: at, pre: true };
    const entries = { ...h, what: "entries", nr: "1", at, commit: 0, joined: true };
    const log = { ...h, what: "log", nr: "1", after: 0, line: "" };
    for (const q of [vote, entries, log, { ...h, what: "who" }, { ...h, what: "who", nr: "1" }]) expect(await links.ask(1, "/member", q, 3_000)).toMatchObject({ from: 1 });
    const bad = [
      null, 5, "who", [], {}, { ...h, what: "x" }, { what: "who" }, { ...h, what: "who", from: "2" }, { ...h, what: "who", id: 5 }, { ...h, what: "who", nr: 5 }, { ...h, what: "who", term: -1 }, { ...h, what: "who", term: 1.5 },
      { ...h, what: "who", term: "1" }, { ...vote, pre: "yes" }, { ...vote, last: undefined }, { ...vote, last: { i: 1 } }, { ...vote, last: { i: "1", t: 0 } }, { ...entries, nr: 1 }, { ...entries, at: null }, { ...entries, at: { i: 1, t: -1 } },
      { ...entries, commit: "0" }, { ...entries, joined: 1 }, { ...log, nr: undefined }, { ...log, after: -1 }, { ...log, line: 5 },
    ];
    for (const q of bad) await expect(links.ask(1, "/member", q, 3_000), JSON.stringify(q)).rejects.toThrow("this is not a question of this machine");
    expect([one.member.isLeader(), one.member.term(), errors]).toEqual([true, 1, []]);
  });

  it("takes back a name's tokens everywhere, whoever is asked, and lets nobody do that for somebody else", async () => {
    const { three } = await cluster();
    const [one, two, last] = await three();
    const { asha, proof } = await signIn(two);
    expect((await two.runner.desk.submit(asha, buy(100, 1), proof)).ok).toBe(true);
    const ravi = await last.runner.desk.join("Ravi", undefined);
    const stranger = { token: ravi.ok ? ravi.value.token : "", operator: false };
    expect(await last.runner.desk.revoke(asha, stranger)).toMatchObject({ ok: false, why: "not signed in" });
    expect(await last.runner.desk.revoke(asha, { token: "x", operator: true })).toMatchObject({ ok: false, why: "not signed in" });
    const fresh = await last.runner.desk.revoke(asha, proof);
    const token = fresh.ok ? fresh.value.token : "";
    for (const m of [one, two, last]) {
      await expect.poll(() => m.market.who(proof.token), { timeout: 3_000 }).toBeUndefined();
      expect(m.market.who(token)).toBe(asha);
    }
    // An operator who has proved who he is can do it for others, at any machine.
    expect(await two.runner.desk.submit(asha, buy(99, 1), { ...stranger, operator: true })).toMatchObject({ ok: true });
  });

  it("ends if its disk fails, and tells nobody that something is confirmed", async () => {
    const { three, errors, disks } = await cluster();
    const [one] = await three();
    const { asha, proof } = await signIn(one);
    (disks[0] as MemoryFileSystem).failNextFsync = true;
    const answer = one.runner.desk.submit(asha, buy(100, 1), proof).then((a) => a.ok, () => "no answer");
    await expect.poll(() => errors.length, { timeout: 3_000 }).toBeGreaterThan(0);
    expect(String(errors[0])).toContain("fsync");
    one.runner.close(); // what serve does then
    expect(await Promise.race([answer, new Promise((done) => setTimeout(() => done("nothing"), 500))])).not.toBe(true);
  });
});
