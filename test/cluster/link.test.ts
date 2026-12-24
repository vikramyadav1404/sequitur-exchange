// The connections between the machines (D85), with real sockets: who gets in, and as whom.

import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import type { Server } from "node:https";
import { afterEach, describe, expect, it } from "vitest";
import { newCluster, parseConfig, type ClusterConfig, type Who } from "../../src/cluster/config.js";
import { listenForPeers, MAX_MESSAGE, PeerLinks } from "../../src/cluster/link.js";

const open: (() => void)[] = [];
afterEach(() => open.splice(0).forEach((f) => f()));

const files = (): Record<string, ClusterConfig> => newCluster([1, 2, 3].map(() => ({ host: "127.0.0.1", port: 1 })), (n) => randomBytes(n).toString("hex"));

/** Machine 1 listens. Returns what it has heard, and everybody's way to it. */
async function start(change: (c: ClusterConfig) => ClusterConfig = (c) => c) {
  const all = files();
  const heard: [Who, string, unknown][] = [];
  const refused: string[] = [];
  const server: Server = listenForPeers(change(all["1"] as ClusterConfig), async (from, path, body) => (heard.push([from, path, body]), { you: from }), (why) => refused.push(why));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  open.push(() => (server.close(), server.closeAllConnections()));
  const as = (c: ClusterConfig): PeerLinks => {
    const links = new PeerLinks({ ...c, nodes: { ...c.nodes, 1: { host: "127.0.0.1", port } } });
    open.push(() => links.close());
    return links;
  };
  return { all, heard, refused, port, as };
}

describe("a connection between machines", () => {
  it("knows who the other side is by its key, and brings a question and its answer", async () => {
    const { all, heard, as } = await start();
    for (const who of ["2", "3", "operator"]) expect(await as(all[who] as ClusterConfig).ask(1, "/x", { a: "\u00fc" }, 2_000)).toEqual({ you: who === "operator" ? who : Number(who) });
    expect(heard).toEqual([[2, "/x", { a: "\u00fc" }], [3, "/x", { a: "\u00fc" }], ["operator", "/x", { a: "\u00fc" }]]);
  });

  it("does not come about with a wrong key, with the key of another machine, or from another cluster", async () => {
    const { all, heard, refused, as } = await start();
    const two = all["2"] as ClusterConfig;
    const strangers: ClusterConfig[] = [
      { ...two, keys: { ...two.keys, 1: ["ab".repeat(32)] } },
      { ...two, me: 3 }, // machine 2 pretends to be machine 3
      { ...two, me: "operator" },
      { ...two, cluster: "c-other" },
      files()["2"] as ClusterConfig,
    ];
    for (const c of strangers) await expect(as(c).ask(1, "/x", {}, 2_000)).rejects.toThrow();
    expect([heard, refused.length]).toEqual([[], strangers.length]);
  });

  it("does not come about without TLS, without a key, or if the one who answers does not have the key", async () => {
    const { all, heard, port } = await start();
    const plain = connect(port, "127.0.0.1");
    plain.on("error", () => {});
    const closed = new Promise((done) => plain.once("close", done));
    plain.write("POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}");
    await closed;
    const { request } = await import("node:https");
    await expect(new Promise((done, fail) => request({ port, host: "127.0.0.1", rejectUnauthorized: false }, done).on("error", fail).end())).rejects.toThrow();
    // Somebody else at the address of machine 1:
    const fake = await start();
    const links = new PeerLinks({ ...(all["2"] as ClusterConfig), nodes: { 1: { host: "127.0.0.1", port: fake.port }, 2: { host: "x", port: 1 }, 3: { host: "x", port: 1 } } });
    open.push(() => links.close());
    await expect(links.ask(1, "/x", { secret: 1 }, 2_000)).rejects.toThrow();
    expect([heard, fake.heard]).toEqual([[], []]);
  });

  it("goes on while keys are being changed", async () => {
    const fresh = "cd".repeat(32);
    const { all, as } = await start((c) => ({ ...c, keys: { ...c.keys, 2: [...(c.keys[2] ?? []), fresh] } }));
    const two = all["2"] as ClusterConfig;
    const old = two.keys[1] as readonly string[];
    for (const keys of [old, [...old, fresh], [fresh, ...old], [fresh]]) expect(await as({ ...two, keys: { ...two.keys, 1: keys } }).ask(1, "/x", {}, 2_000)).toEqual({ you: 2 });
  });

  it("does not take a message that is too long, and does not wait for ever", async () => {
    const { all, heard, as } = await start();
    await expect(as(all["2"] as ClusterConfig).ask(1, "/x", "x".repeat(MAX_MESSAGE), 5_000)).rejects.toThrow();
    expect(heard).toEqual([]);
    const silent = (await import("node:net")).createServer(() => {});
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    open.push(() => silent.close());
    const c = all["2"] as ClusterConfig;
    const links = new PeerLinks({ ...c, nodes: { ...c.nodes, 1: { host: "127.0.0.1", port: (silent.address() as { port: number }).port } } });
    open.push(() => links.close());
    await expect(links.ask(1, "/x", {}, 200)).rejects.toThrow("machine 1 does not answer");
  });
});

describe("cluster.json", () => {
  it("of a new cluster has a key of its own for every pair, and each machine has only its own keys", () => {
    const all = files();
    const text = (c: unknown): string => JSON.stringify(c);
    for (const c of Object.values(all)) expect(parseConfig(text(c))).toEqual({ ok: true, value: c });
    expect(all["1"]?.keys[2]).toEqual(all["2"]?.keys[1]);
    const keys = new Set(Object.values(all).flatMap((c) => Object.values(c.keys).flat()));
    expect(keys.size).toBe(6);
    expect(text(all["1"])).not.toContain(all["2"]?.keys[3]?.[0]);
  });

  it("is refused if something in it is missing or makes no sense", () => {
    const good = files()["1"] as ClusterConfig;
    for (const [change, why] of [
      [{ cluster: "x" }, '"cluster" must be'], [{ me: 4 }, '"me" must be'], [{ nodes: { 1: good.nodes[1], 2: good.nodes[2] } }, "host and port of machine 3"],
      [{ nodes: { ...good.nodes, 2: { host: "a", port: 70_000 } } }, "host and port of machine 2"], [{ keys: { ...good.keys, 3: [] } }, "for machine 3"],
      [{ keys: { ...good.keys, operator: ["short"] } }, "for the operator"], [{ keys: { ...good.keys, 2: good.keys[3] } }, "are the same"],
    ] as const) {
      const r = parseConfig(JSON.stringify({ ...good, ...change }));
      expect(r.ok ? "" : r.error).toContain(why);
    }
    expect(parseConfig("{")).toEqual({ ok: false, error: "it is not JSON" });
  });
});
