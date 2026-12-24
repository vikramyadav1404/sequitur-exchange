// WHO BELONGS TO THE CLUSTER (D85): the file `cluster.json` of one machine. It says which machine this is, where the three are, and has the keys. Every
// pair of machines has a key of its own, and so has the operator's program with every machine. So nobody can speak for somebody else: with all
// that machine 2 knows, it can't pretend to be machine 3 to machine 1.
//
// There can be more than one key for a pair. Any of them is accepted, and the first one is used. So keys can be changed without stopping the market:
// add the new one behind the old one everywhere, then put it first everywhere, then take the old one away.

import { err, ok, type Result } from "../domain/types.js";
import { NODES, type NodeNr } from "./member.js";

export type Address = { readonly host: string; readonly port: number };
export type Who = NodeNr | "operator";
export type ClusterConfig = {
  /** A random name, so that machines of two clusters never mix. */
  readonly cluster: string;
  readonly me: Who;
  readonly nodes: Readonly<Record<NodeNr, Address>>;
  /** What this one shares with each of the others: 64 hex digits each. */
  readonly keys: Readonly<Partial<Record<Who, readonly string[]>>>;
};

const KEY = /^[0-9a-f]{64}$/;
const others = (me: Who): Who[] => ([...NODES, "operator"] as const).filter((w) => w !== me);

export function parseConfig(text: string): Result<ClusterConfig> {
  let raw: Record<string, unknown>;
  try {
    raw = Object(JSON.parse(text)) as Record<string, unknown>;
  } catch {
    return err("it is not JSON");
  }
  const { cluster, me, nodes, keys } = raw as { cluster?: unknown; me?: unknown; nodes?: unknown; keys?: unknown };
  if (typeof cluster !== "string" || !/^[\w-]{4,64}$/.test(cluster)) return err('"cluster" must be a name with 4 to 64 letters, digits, "-" or "_"');
  if (me !== "operator" && !NODES.includes(me as NodeNr)) return err('"me" must be 1, 2, 3 or "operator"');
  const places = Object(nodes) as Record<string, { host?: unknown; port?: unknown } | undefined>;
  for (const n of NODES) {
    const { host, port } = places[n] ?? {};
    if (typeof host !== "string" || host === "" || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535) return err(`"nodes" must say host and port of machine ${n}`);
  }
  const shared = Object(keys) as Record<string, unknown>;
  const all: string[] = [];
  for (const o of others(me as Who)) {
    const list = shared[o];
    if (!Array.isArray(list) || list.length === 0 || !list.every((k) => typeof k === "string" && KEY.test(k))) return err(`"keys" must have at least one key of 64 hex digits for ${o === "operator" ? "the operator" : `machine ${o}`}`);
    all.push(...(list as string[]));
  }
  if (new Set(all).size !== all.length) return err('two of the "keys" are the same: every pair needs one of its own');
  return ok({ cluster, me: me as Who, nodes: places as ClusterConfig["nodes"], keys: shared as ClusterConfig["keys"] });
}

/** The files of a new cluster: one for every machine, and one for the operator. */
export function newCluster(nodes: readonly Address[], random: (bytes: number) => string): Record<string, ClusterConfig> {
  const cluster = `c-${random(6)}`;
  const names: Who[] = [...NODES, "operator"];
  const keys = new Map<string, string>();
  const keyOf = (a: Who, b: Who): string => {
    const pair = [a, b].map(String).sort().join("+");
    if (!keys.has(pair)) keys.set(pair, random(32));
    return keys.get(pair) as string;
  };
  const places = Object.fromEntries(NODES.map((n) => [n, nodes[n - 1] as Address])) as ClusterConfig["nodes"];
  return Object.fromEntries(names.map((me) => [String(me), { cluster, me, nodes: places, keys: Object.fromEntries(others(me).map((o) => [o, [keyOf(me, o)]])) }]));
}
