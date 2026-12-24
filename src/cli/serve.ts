// Usage: npm run serve [-- --port <n>] [--lan] [--dir <dir>] [--no-house] [--seed <n>] [--durability per-event|batch:N|none]
// Runs one market for everybody who opens the page (D58): the web app and its API on http://localhost:8080. The market is
// kept in --dir (default data/market, a durable exchange directory, D39-D41), so it goes on where it was after a restart.
//   --lan        also for other devices in this network; without it only this computer can connect
//   --name <n>   a name under which others reach this server, as in the address of the page (more than one: a,b)
//   --proxy      there is a proxy or tunnel in front of it, which speaks TLS and says in x-forwarded-for who is calling
//   --host <a>   listen on this address; a host in the internet usually wants 0.0.0.0, and then --name, too
//   --public-log everybody can read the log, not only who has a name. It says who sent every order
//   --new-names-key  make a new key for the names. All tokens are worthless then; use it if somebody has read the old one
//   --no-house   without the two traders of the house (src/server/house.ts)
// Variables: PORT, as hosting services set it, and SEQUITUR_OPERATOR_KEY, if the operator's key shall stay the same.
// What all of this protects against, and what not: docs/security.md (D75-D77).

import { randomBytes } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { ok } from "../domain/types.js";
import { systemClock } from "../sequencer/sequencer.js";
import { serveConfig, warnings } from "../server/config.js";
import { usualFolder } from "../server/folder.js";
import { House } from "../server/house.js";
import { createMarketServer, LIMITS } from "../server/http.js";
import { Market } from "../server/market.js";
import { KEY_NAME, newKey } from "../server/names.js";
import { joinPath } from "../storage/fs.js";
import { makePrivate, nodeFs, othersCanRead } from "../storage/nodeFs.js";
import { durabilityFlag, fail, intFlag, openLog, parseArgs } from "./args.js";
import { recoveryNotes, takeMarket } from "./market.js";

const args = parseArgs(process.argv.slice(2), ["port", "host", "name", "dir", "seed", "durability"], ["lan", "proxy", "public-log", "new-names-key", "no-house"]);
if (args.positional.length > 0) fail(`unknown argument ${args.positional[0]}`);
const wanted = serveConfig({
  port: args.flags.get("port") ?? process.env["PORT"],
  host: args.flags.get("host"),
  name: args.flags.get("name"),
  lan: args.switches.has("lan"),
  behindProxy: args.switches.has("proxy"),
  publicLog: args.switches.has("public-log"),
  operatorKey: process.env["SEQUITUR_OPERATOR_KEY"],
  ownNames: [...lanAddresses(), hostname(), `${hostname()}.local`],
  openFiles: openFiles(),
});
if (!wanted.ok) fail(wanted.error);
const config = wanted.value;
const { port, host } = config;
const durability = durabilityFlag(args);
const named = args.flags.get("dir");
const folder = named === undefined ? usualFolder(nodeFs) : ok(named);
if (!folder.ok) fail(folder.error);
const dir = folder.value;

const page = nodeFs.read(fileURLToPath(new URL("../../web/dist/single/index.html", import.meta.url)));
if (page === undefined) fail("the web app is not built: run `npm run serve`, or `npm run serve:build` once");

await takeMarket(dir, "Is the server already running?");

const notes: string[] = [];
const keyFile = joinPath(dir, KEY_NAME);
if (args.switches.has("new-names-key")) {
  newKey(nodeFs, dir, makeKey);
  notes.push(`names:       there is a new key. Nobody can prove his name with an old token any more; the operator can give out new ones (POST /api/revoke).`);
}
// Older versions let every user of this computer read the key, and with it everybody can make a token for every name.
if (othersCanRead(keyFile)) {
  const now = makePrivate(keyFile) ? "Now only you can." : "This program can't change that: the file belongs to somebody else.";
  notes.push(`names:       other users of this computer could read ${keyFile}. ${now} If somebody else uses this computer: --new-names-key`);
}
if (othersCanRead(dir)) notes.push(`market:      other users of this computer can read ${dir}. To change that:  chmod 700 ${dir}`);

const market = openLog(() =>
  Market.open({
    fs: nodeFs,
    dir,
    clock: systemClock,
    makeKey,
    ...(durability === undefined ? {} : { durability }),
  }),
);

let timer: NodeJS.Timeout | undefined;
if (!args.switches.has("no-house")) {
  const house = new House(market, intFlag(args, "seed") ?? 1);
  house.step(); // fills the book
  // Only while somebody is there, so that the log does not grow for nobody.
  timer = setInterval(() => guard(() => (market.online() > 0 ? house.step() : undefined)), 1_000);
}

const operatorKey = config.operatorKey ?? randomBytes(16).toString("base64url");
const damages = new Set<string>(); // each is said once
const limited = new Map<string, number>();
const server = createMarketServer({
  market,
  page,
  operatorKey,
  onError,
  onDamage,
  names: config.names,
  openLog: config.openLog,
  needsRef: config.needsRef,
  behindProxy: config.behindProxy,
  limits: { connections: Math.min(LIMITS.connections, config.connections) },
  onLimit: (what) => limited.set(what, (limited.get(what) ?? 0) + 1),
});
server.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EADDRINUSE") fail(`port ${port} is in use. Is the server already running? Otherwise choose another one: npm run serve -- --port ${port + 1}`);
  broken(e);
});
server.listen(port, host, () => {
  const recovered = market.recovered();
  const { state, from, replayed } = recovered;
  console.log("Sequitur is live.\n");
  console.log(`  open:        http://localhost:${port}`);
  if (args.switches.has("lan")) for (const a of lanAddresses()) console.log(`  same Wi-Fi:  http://${a}:${port}`);
  console.log(`  operator:    ${operatorLine()}`);
  console.log(`  market:      ${dir}, ${state.lastSeq === 0 ? "new" : `${state.lastSeq} events recovered (${from === "empty" ? "all" : `${from} and ${replayed}`} replayed)`}`);
  for (const note of recoveryNotes(recovered)) console.log(`  recovery:    ${note}`);
  for (const note of notes) console.log(`  ${note}`);
  for (const warning of warnings(config)) console.log(`  careful:     ${warning}`);
  console.log("\nCtrl+C stops it. The market is kept.");
});

// Once a minute at most, so that nobody can fill a disk with this.
setInterval(() => {
  if (limited.size === 0) return;
  console.error(`refused in the last minute: ${[...limited].map(([what, n]) => `${n} x ${what}`).join(", ")}`);
  limited.clear();
}, 60_000).unref();

// Node starts its debugger at this signal, and the debugger can do everything that this process can.
if (process.platform !== "win32") process.on("SIGUSR1", () => {});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    guard(() => market.close());
    server.close();
    server.closeAllConnections();
    console.log(`\nStopped after event ${market.last()}. The next start goes on from there.`);
    process.exit(0);
  });
}

/** The state in memory is right, and new events are written behind the damage. But the next start will refuse this log. */
function onDamage(what: string): void {
  if (damages.has(what)) return;
  damages.add(what);
  console.error(`DAMAGE: ${what}. The market goes on, but it will not open again with this log. Copy the whole directory now, and see docs/storage.md.`);
}

/**
 * The link that makes somebody the operator. What a server on the internet prints often ends up in a log that more people can read, so there
 * the link goes into a file. And a key that was given to this program is known already.
 */
function operatorLine(): string {
  if (config.operatorKey !== undefined) return "the key in SEQUITUR_OPERATOR_KEY; open the page with #operator=<key> behind the address";
  const link = `http://localhost:${port}/#operator=${operatorKey}`;
  if (!config.reachable || process.stdout.isTTY) return `${link}   (may change the market phase; keep it to yourself)`;
  const file = joinPath(dir, "operator.link");
  nodeFs.create(file);
  nodeFs.append(file, `${link}\n`);
  return `the link is in ${file}, which only you can read`;
}

function makeKey(): string {
  return randomBytes(32).toString("hex");
}

/** How many files this process may have open, if the system says it. Every connection is one. */
function openFiles(): number | undefined {
  try {
    const report = process.report as typeof process.report & { excludeNetwork?: boolean };
    report.excludeNetwork = true; // it is not needed here, and looking up names can take long
    const { userLimits } = report.getReport() as unknown as { userLimits?: { open_files?: { soft?: unknown } } };
    const soft = Number(userLimits?.open_files?.soft);
    return Number.isSafeInteger(soft) && soft > 0 ? soft : undefined;
  } catch {
    return undefined;
  }
}

/** Something went wrong while a request was answered. Only if it was the market itself, the process has to end. */
function onError(e: unknown): void {
  if (market.hasFailed()) broken(e);
  console.error("a request failed because of a mistake in this program; the market goes on:", e);
}

/** After an error the exchange must not go on (D49). The process ends, and the next start recovers from the disk. */
function broken(e: unknown): never {
  console.error("the server stops because of an error:", e);
  process.exit(1);
}

function guard(work: () => void): void {
  try {
    work();
  } catch (e) {
    broken(e);
  }
}

function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((a) => a.family === "IPv4" && !a.internal)
    .map((a) => a.address);
}
