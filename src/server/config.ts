// HOW THE SERVER MAY BE REACHED (D77): what follows from the arguments and variables of `npm run serve`, decided before anything is opened.
// Only this computer can reach the server unless somebody says otherwise. Whoever opens it to a network has to say under which name,
// and then stricter rules apply. A setting that is missing or makes no sense stops the start; there is no guess in its place.

import { err, ok, type Result } from "../domain/types.js";
import { NEW_NAMES, type NewNames } from "./protocol.js";

export type Given = {
  readonly port: string | undefined; // --port, or the variable PORT that hosting services set
  readonly host: string | undefined;
  readonly name: string | undefined; // --name: host names, separated by commas
  readonly lan: boolean;
  readonly behindProxy: boolean; // --proxy
  readonly publicLog: boolean;
  readonly publicData: boolean; // --public-data: what src/server/publicData.ts makes of the market, without a name (D96)
  readonly accounts: string | undefined; // --accounts: who gets a new name (D95)
  readonly operatorKey: string | undefined; // the variable SEQUITUR_OPERATOR_KEY
  readonly metricsKey: string | undefined; // the variable SEQUITUR_METRICS_KEY
  /** What this computer is called in its network: its addresses, and its name. */
  readonly ownNames: readonly string[];
  /** How many files and connections the process may have open; undefined if that is not known. */
  readonly openFiles: number | undefined;
};

export type Config = {
  readonly port: number;
  readonly host: string;
  /** Can somebody else than this computer send requests? */
  readonly reachable: boolean;
  readonly names: ReadonlySet<string>;
  readonly behindProxy: boolean;
  readonly openLog: boolean;
  readonly publicData: boolean;
  readonly newNames: NewNames;
  readonly needsRef: boolean;
  readonly operatorKey: string | undefined; // undefined: make one
  readonly metricsKey: string | undefined; // undefined: only the operator can read the metrics
  readonly connections: number;
};

const HERE = ["localhost", "127.0.0.1", "[::1]"];
const isLoopback = (host: string): boolean => host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
const NAME = /^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*$|^\[[0-9a-f:.]+\]$/;

const KEY = /^[\w-]{32,200}$/;
const GOOD_KEY = `must have 32 to 200 letters, digits, "-" or "_". Make one with:  node -p "crypto.randomBytes(24).toString('base64url')"`;

/** So many connections at most (docs/security.md). Everybody has a page open and sends an order now and then. */
const MOST_CONNECTIONS = 1_000;
/** So many open files are left for the market itself: its log, snapshots, the lock, and what Node needs. */
const RESERVED_FILES = 64;

export function serveConfig(g: Given): Result<Config> {
  const port = Number(g.port ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return err(`the port must be a number from 1 to 65535, got ${JSON.stringify(g.port)}`);
  const host = g.host ?? (g.lan ? "0.0.0.0" : "127.0.0.1");
  const given = (g.name ?? "").split(",").map((n) => n.trim().toLowerCase()).filter((n) => n !== "");
  const wrong = given.find((n) => !NAME.test(n));
  if (wrong !== undefined) return err(`--name takes host names as they are in the address of the page, without http:// and without a port, got ${JSON.stringify(wrong)}`);
  if (!isLoopback(host) && !g.lan && given.length === 0) {
    return err(
      `with --host ${host} others can reach this server, so it has to know under which name:\n` +
        `  --lan             for the devices of your own network\n` +
        `  --name <name>     for the internet, the name in the address of the page. TLS is then the task of the proxy in front of it (--proxy)`,
    );
  }
  if (g.behindProxy && given.length === 0) return err("--proxy needs --name: the name under which the proxy shows this server");
  if (g.operatorKey !== undefined && !KEY.test(g.operatorKey)) return err(`SEQUITUR_OPERATOR_KEY ${GOOD_KEY}`);
  if (g.metricsKey !== undefined && !KEY.test(g.metricsKey)) return err(`SEQUITUR_METRICS_KEY ${GOOD_KEY}`);
  // A program that only watches must not have the key that stops the market.
  if (g.metricsKey !== undefined && g.metricsKey === g.operatorKey) return err("SEQUITUR_METRICS_KEY and SEQUITUR_OPERATOR_KEY must be two different keys");
  const connections = Math.min(MOST_CONNECTIONS, (g.openFiles ?? Infinity) - RESERVED_FILES);
  if (connections < 16) return err(`this process may only open ${g.openFiles} files, which is too few for a server. Raise the limit (ulimit -n)`);
  const reachable = !isLoopback(host) || given.length > 0;
  const newNames = NEW_NAMES.find((way) => way === (g.accounts ?? "open"));
  if (newNames === undefined) return err(`--accounts takes one of ${NEW_NAMES.join(", ")}, got ${JSON.stringify(g.accounts)}`);
  if (newNames === "password" && reachable && !g.behindProxy) {
    return err("--accounts password needs TLS, because a password that goes over plain HTTP is no secret: put a proxy in front of the server and say so with --proxy. Without one there is --accounts operator");
  }
  return ok({
    port,
    host,
    reachable,
    names: new Set([...HERE, ...given, ...(g.lan ? g.ownNames.map((n) => n.toLowerCase()) : [])]),
    behindProxy: g.behindProxy,
    openLog: g.publicLog,
    publicData: g.publicData,
    newNames,
    needsRef: reachable,
    operatorKey: g.operatorKey,
    metricsKey: g.metricsKey,
    connections,
  });
}

/** What the operator should know about a server that others can reach. */
export function warnings(c: Config): string[] {
  if (!c.reachable) return [];
  return [
    ...(c.behindProxy ? [] : ["this server speaks plain HTTP. Whoever can read the traffic can read the tokens in it, and so it takes no passwords. On the internet put a proxy with TLS in front of it, and say so with --proxy."]),
    ...(c.openLog ? ["everybody can read the log, which says who sent every order (--public-log)."] : []),
  ];
}
