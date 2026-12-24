// Three machines with real connections (D83 to D85), in one process: the desk of every machine, the operator's calls, and what is refused.
// Real processes with networks and disks of their own were tried by hand; docs/cluster.md says how.

import { randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { newCluster, type ClusterConfig } from "../../src/cluster/config.js";
import { PeerLinks } from "../../src/cluster/link.js";
import { MarketLedger } from "../../src/cluster/marketLedger.js";
import { Member, NODES, type NodeNr, type State } from "../../src/cluster/member.js";
import { Runner, type LeadReply } from "../../src/cluster/runner.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { buy } from "../support/server.js";

const asha = "Asha" as ParticipantId;
const open: (() => void)[] = [];
afterEach(() => open.splice(0).forEach((f) => f()));

const freePort = (): Promise<number> => new Promise((done) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => done(port));
  });
});

async function cluster() {
  const ports = await Promise.all(NODES.map(freePort));
  const all = newCluster(ports.map((port) => ({ host: "127.0.0.1", port })), (n) => randomBytes(n).toString("hex"));
  const errors: unknown[] = [];
  const disks = NODES.map(() => new MemoryFileSystem());
  const start = (nr: NodeNr, first = false) => {
    const fs = disks[nr - 1] as MemoryFileSystem;
    const clock = { now: () => Date.now() };
    const ledger = MarketLedger.open({ fs, dir: "m", clock, makeKey: () => randomBytes(32).toString("hex") });
    const config = all[nr] as ClusterConfig;
    const member = Member.open({ fs, dir: "m", ledger, node: nr, cluster: config.cluster, makeId: () => randomBytes(4).toString("hex"), first });
    const runner = new Runner({ config, member, ledger, clock, onError: (e) => errors.push(e), say: () => {} });
    runner.start();
    open.push(() => runner.close());
    return { runner, member, ledger, market: ledger.market };
  };
  const operator = new PeerLinks(all["operator"] as ClusterConfig);
  open.push(() => operator.close());
  const lead = (n: NodeNr, alone = false) => operator.ask(n, "/lead", { alone }, 20_000) as Promise<LeadReply>;
  return { all, errors, start, operator, lead };
}

describe("three machines with real connections", () => {
  it("begin, take orders at every machine, change the leader, and refuse what is not allowed", async () => {
    const { all, errors, start, operator, lead } = await cluster();
    const [one, two, last] = [start(1, true), start(2), start(3)];
    expect(await lead(2, true)).toMatchObject({ leader: false, why: [expect.stringContaining("is new")] });
    await expect.poll(() => lead(1, true).then((r) => r.ready || r.why), { timeout: 10_000 }).toEqual(expect.anything());
    await expect.poll(() => [one, two, last].map((m) => m.member.state().role), { timeout: 10_000 }).toEqual(["leader", "follower", "follower"]);

    // Somebody signs in at machine 2 and trades at all three.
    const joined = await two.runner.desk.join("Asha", undefined);
    const token = joined.ok ? joined.value.token : "";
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
    const links = new PeerLinks(all["2"] as ClusterConfig);
    open.push(() => links.close());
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
