// Machines of a cluster (D83 to D85) with real connections, in one process. Whatever a test opens here is closed when the test ends.

import { randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { expect, onTestFinished } from "vitest";
import { newCluster, type ClusterConfig } from "../../src/cluster/config.js";
import { listenForPeers, PeerLinks } from "../../src/cluster/link.js";
import { MarketLedger } from "../../src/cluster/marketLedger.js";
import { Member, NODES, type NodeNr } from "../../src/cluster/member.js";
import { Runner, type LeadReply } from "../../src/cluster/runner.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";

export const asha = "Asha" as ParticipantId;

/** For a question of a test to which there is an answer. It only ends a test in which there is none, and says nothing about how fast an answer is. */
export const ASK_MS = 60_000;

const freePort = (): Promise<number> => new Promise((done) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => done(port));
  });
});

export async function cluster() {
  const ports = await Promise.all(NODES.map(freePort));
  const all = newCluster(ports.map((port) => ({ host: "127.0.0.1", port })), (n) => randomBytes(n).toString("hex"));
  const errors: unknown[] = [];
  const said: string[] = [];
  const gone: { machine: NodeNr; who: ParticipantId; seq: number }[] = [];
  const disks = NODES.map(() => new MemoryFileSystem());
  const start = (nr: NodeNr, first = false) => {
    const fs = disks[nr - 1] as MemoryFileSystem;
    const clock = { now: () => Date.now() };
    const ledger = MarketLedger.open({ fs, dir: "m", clock, makeKey: () => randomBytes(32).toString("hex") });
    const config = all[nr] as ClusterConfig;
    const member = Member.open({ fs, dir: "m", ledger, node: nr, cluster: config.cluster, makeId: () => randomBytes(4).toString("hex"), first });
    const runner = new Runner({ config, member, ledger, clock, onError: (e) => errors.push(e), say: (what) => said.push(`${nr} ${what}`), onGone: (who, seq) => gone.push({ machine: nr, who, seq }) });
    runner.start();
    onTestFinished(() => runner.close());
    return { runner, member, ledger, market: ledger.market };
  };
  const operator = new PeerLinks(all["operator"] as ClusterConfig);
  onTestFinished(() => operator.close());
  const lead = (n: NodeNr, alone = false) => operator.ask(n, "/lead", { alone }, ASK_MS) as Promise<LeadReply>;
  /** All three at work, machine 1 leads, and the two others have what it has written. Without that its last entries could still be on their way when a test begins. */
  const three = async () => {
    const machines = [start(1, true), start(2), start(3)] as const;
    await expect.poll(() => lead(1, true).then((r) => r.ready)).toBe(true);
    await expect.poll(() => machines.map((m) => m.member.state().role)).toEqual(["leader", "follower", "follower"]);
    const entries = () => machines.map((m) => m.member.lastEntry());
    await expect.poll(entries).toEqual(Array(3).fill(machines[0].member.lastEntry()));
    return machines;
  };
  /** Speak to the others as machine `nr`, without its program. */
  const as = (nr: NodeNr): PeerLinks => {
    const links = new PeerLinks(all[nr] as ClusterConfig);
    onTestFinished(() => links.close());
    return links;
  };
  /** Answer the others as machine `nr`, without its program. An error is an answer, too: it says that it was no question. `gone`: nobody waits for the answer any more. */
  const play = async (nr: NodeNr, answer: (q: never, path: string, gone: AbortSignal) => unknown): Promise<void> => {
    const config = all[nr] as ClusterConfig;
    const server = listenForPeers(config, async (_, path, body, gone) => answer(body as never, path, gone), () => {});
    onTestFinished(() => (server.close(), server.closeAllConnections()));
    await new Promise<void>((done, fail) => server.once("error", fail).listen(config.nodes[nr].port, "127.0.0.1", done));
  };
  return { all, errors, said, gone, disks, start, operator, lead, three, as, play };
}
export type Running = ReturnType<Awaited<ReturnType<typeof cluster>>["start"]>;

/** What stands in the log for Asha (D91), and what she needs to send commands. */
export const signIn = async (m: Running) => {
  const joined = await m.runner.desk.join("Asha", undefined);
  if (!joined.ok) throw new Error(joined.error);
  return { asha: joined.value.participant as ParticipantId, proof: { token: joined.value.token, operator: false } };
};
