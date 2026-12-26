// Usage: npm run serve [-- --port <n>] [--lan] [--dir <dir>] [--no-house] [--seed <n>] [--durability per-event|group|batch:N|none]
// Runs one market for everybody who opens the page (D58): the web app and its API on http://localhost:8080. The market is
// kept in --dir (default data/market, a durable exchange directory, D39-D41), so it goes on where it was after a restart.
//   --lan        also for other devices in this network; without it only this computer can connect
//   --name <n>   a name under which others reach this server, as in the address of the page (more than one: a,b)
//   --proxy      there is a proxy or tunnel in front of it, which speaks TLS and says in x-forwarded-for who is calling
//   --host <a>   listen on this address; a host in the internet usually wants 0.0.0.0, and then --name, too
//   --durability group  orders that come at the same moment share one fsync. All of them are on the disk before anybody hears of them, but after a
//                power cut the start may ask the operator (D98)
//   --public-data  everybody can read prices, quantities and trades at /api/market, without a name and without seeing whose they are (D96)
//   --public-log everybody can read the log, not only who has a name. It says who sent every order
//   --accounts <who>  who gets a new name (D95). "open": whoever comes, and a password is his choice; "password": whoever sets one; "operator": only
//                whom the operator gives one
//   --new-names-key  make a new key for the names. All tokens are worthless then; use it if somebody has read the old one
//   --no-house   without the two traders of the house (src/server/house.ts)
//   --cluster <f> this is one of three machines (D83): <f> is its cluster.json, made by `npm run cluster -- init`. See docs/cluster.md
//   --first      with --cluster, for the very first start of machine 1: the cluster begins with the market in --dir, or with a new one
// Variables: PORT, as hosting services set it; SEQUITUR_OPERATOR_KEY, if the operator's key shall stay the same; and SEQUITUR_METRICS_KEY, the key
// for a program that watches the server (docs/monitoring.md).
// What all of this protects against, and what not: docs/security.md (D75-D77).

import { randomBytes } from "node:crypto";
import { DamagedJournalError } from "../cluster/journal.js";
import { parseConfig, type ClusterConfig } from "../cluster/config.js";
import { MarketLedger } from "../cluster/marketLedger.js";
import { Member, MemberError, type NodeNr } from "../cluster/member.js";
import { Runner } from "../cluster/runner.js";
import { hostname, networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { ok, type Output, type SequencedEvent } from "../domain/types.js";
import { systemClock } from "../sequencer/sequencer.js";
import { serveConfig, warnings } from "../server/config.js";
import { Absent, TICK_MS, type Send } from "../server/absent.js";
import { usualFolder } from "../server/folder.js";
import { House, type Floor } from "../server/house.js";
import { createMarketServer, LIMITS } from "../server/http.js";
import { Market } from "../server/market.js";
import { KEY_NAME, newKey } from "../server/names.js";
import { PublicFeed } from "../server/publicData.js";
import { Watch } from "../server/watch.js";
import { joinPath } from "../storage/fs.js";
import { makePrivate, nodeFs, othersCanRead } from "../storage/nodeFs.js";
import { durabilityFlag, fail, intFlag, openLog, parseArgs } from "./args.js";
import { chainNotes, recoveryNotes, takeMarket } from "./market.js";

const args = parseArgs(process.argv.slice(2), ["port", "host", "name", "dir", "seed", "durability", "cluster", "accounts"], ["first", "lan", "proxy", "public-log", "public-data", "new-names-key", "no-house"]);
if (args.positional.length > 0) fail(`unknown argument ${args.positional[0]}`);
const wanted = serveConfig({
  port: args.flags.get("port") ?? process.env["PORT"],
  host: args.flags.get("host"),
  name: args.flags.get("name"),
  lan: args.switches.has("lan"),
  behindProxy: args.switches.has("proxy"),
  publicLog: args.switches.has("public-log"),
  publicData: args.switches.has("public-data"),
  accounts: args.flags.get("accounts"),
  operatorKey: process.env["SEQUITUR_OPERATOR_KEY"],
  metricsKey: process.env["SEQUITUR_METRICS_KEY"],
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

const cluster = clusterConfig();
await takeMarket(dir, "Is the server already running?", cluster !== undefined);

const notes: string[] = [];
const keyFile = joinPath(dir, KEY_NAME);
if (args.switches.has("new-names-key") && cluster !== undefined) fail("--new-names-key can't be used with --cluster: all three machines need the same key. Take the names back one by one (POST /api/revoke)");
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

const watch = new Watch();
const disk = watch.measured(nodeFs);
let publicData: PublicFeed | undefined; // as soon as the market is open
const onEvent = (event: SequencedEvent, outputs: readonly Output[]): void => {
  watch.event(event, outputs);
  publicData?.event(event, outputs);
};
const begun = performance.now();
const runner = cluster === undefined ? undefined : openLog(() => openMachine(cluster));
const market =
  runner?.market ??
  openLog(() =>
    Market.open({
      fs: disk,
      dir,
      clock: systemClock,
      makeKey,
      onEvent,
      ...(durability === undefined ? {} : { durability }),
    }),
  );

const notReady = (): string | undefined => (market.isOpen() ? runner?.machine.notReady() : "the market is closed");
watch.opened({ market, recoverySeconds: (performance.now() - begun) / 1_000, isReady: () => notReady() === undefined, ...(runner === undefined ? {} : { cluster: () => runner.machine.figures() }) });

if (config.publicData) publicData = new PublicFeed(() => market.state());

// Whoever is gone and has asked for it (D94). In a cluster the machines do this together.
const absent = runner === undefined ? new Absent(market, { onCancelled: () => watch.cancelledForAbsence() }) : undefined;
if (absent !== undefined) {
  const send: Send = async (who, body) => {
    try {
      return market.submit(who, body);
    } catch (e) {
      return broken(e); // the disk
    }
  };
  setInterval(() => absent.tick(market.isOpen(), send), TICK_MS);
}

// Heads for what comes in slowly (D97). Whoever kills the server can change what came after the last one without anybody noticing it.
const SEAL_MS = 1_000;
setInterval(() => guard(() => market.seal()), SEAL_MS);

let timer: NodeJS.Timeout | undefined;
if (!args.switches.has("no-house")) {
  const floor: Floor = runner === undefined ? market : { phase: () => market.phase(), haltedAt: () => market.haltedAt(), lastPrice: () => market.lastPrice(), book: () => market.book(), submit: (who, body) => void runner.machine.desk.submit(who, body, { token: undefined, operator: false }).catch(onError) };
  const house = new House(floor, intFlag(args, "seed") ?? 1);
  const isOpen = (): boolean => runner === undefined || runner.member.isReady(); // in a cluster only the leader has a house
  if (isOpen()) house.step(); // fills the book
  // Only while somebody is there, so that the log does not grow for nobody.
  timer = setInterval(() => guard(() => (market.online() > 0 && isOpen() ? house.step() : undefined)), 1_000);
}

const operatorKey = config.operatorKey ?? randomBytes(16).toString("base64url");
const damages = new Set<string>(); // each is said once
const limited = new Map<string, number>();
const server = createMarketServer({
  market,
  ...(runner === undefined ? {} : { desk: runner.machine.desk, cluster: () => runner.machine.status() }),
  page,
  operatorKey,
  onError,
  onDamage,
  names: config.names,
  openLog: config.openLog,
  needsRef: config.needsRef,
  behindProxy: config.behindProxy,
  limits: { connections: Math.min(LIMITS.connections, config.connections) },
  onLimit: (what) => {
    limited.set(what, (limited.get(what) ?? 0) + 1);
    watch.limited(what);
  },
  notReady,
  metrics: { text: () => watch.text(), key: config.metricsKey },
  onAnswer: (route, status, ms) => watch.answered(route, status, ms),
  onConnection: (by) => watch.connected(by),
  newNames: config.newNames,
  ...(publicData === undefined ? {} : { publicData }),
  onPassword: (isRight) => watch.password(isRight),
  onHeard: (who) => (absent ?? runner?.machine)?.heard(who),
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
  if (runner !== undefined) console.log(`  cluster:     machine ${cluster?.me} of ${cluster?.cluster}. It is a follower until the operator says something else: npm run cluster -- state`);
  console.log(`  log:         SHA-256 ${headLine()}`);
  console.log(`  market:      ${dir}, ${state.lastSeq === 0 ? "new" : `${state.lastSeq} events recovered (${from === "empty" ? "all" : `${from} and ${replayed}`} replayed)`}`);
  for (const note of [...recoveryNotes(recovered), ...chainNotes(market.chainNews())]) console.log(`  recovery:    ${note}`);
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

// Node starts its debugger at this signal, and the debugger can do everything that this process can. On Windows it is no signal, and no program can turn it down.
// Only Node can, with --disable-sigusr1. `npm run serve` starts it with that (B53).
if (process.platform !== "win32") process.on("SIGUSR1", () => {});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    runner?.machine.close();
    guard(() => market.close());
    server.close();
    server.closeAllConnections();
    console.log(`\nStopped after event ${market.last()}. The next start goes on from there.\nSHA-256 of the log ${headLine()}. Whoever keeps this line in another place can find out later if somebody has changed the log (npm run chain).`);
    process.exit(0);
  });
}

/** As `npm run chain -- <dir> --expect` takes it. */
function headLine(): string {
  const { seq, head } = market.head();
  return `${seq}:${head}`;
}

function clusterConfig(): ClusterConfig | undefined {
  const file = args.flags.get("cluster");
  if (file === undefined) return args.switches.has("first") ? fail("--first needs --cluster") : undefined;
  if (durability !== undefined && durability.kind !== "per-event") fail("in a cluster every event is on the disk before anybody hears of it: --durability can only be per-event");
  const text = nodeFs.read(file);
  if (text === undefined) return fail(`there is no file ${file}`);
  const c = parseConfig(text);
  if (!c.ok) return fail(`${file}: ${c.error}`);
  if (c.value.me === "operator") return fail(`${file} is the file of the operator's program, and not the one of a machine`);
  if (othersCanRead(file)) fail(`other users of this computer can read ${file}, and it has the keys of the cluster. To change that:  chmod 600 ${file}`);
  return c.value;
}

/** One of three machines: its market, the protocol, and the connections to the others. */
function openMachine(config: ClusterConfig): { readonly machine: Runner; readonly member: Member; readonly market: Market } {
  const say = (what: string, more: object = {}): void => console.error(JSON.stringify({ at: new Date().toISOString(), machine: config.me, what, ...more }));
  try {
    const ledger = MarketLedger.open({ fs: disk, dir, clock: systemClock, makeKey, onEvent });
    const member = Member.open({ fs: disk, dir, ledger, node: config.me as NodeNr, cluster: config.cluster, makeId: () => randomBytes(8).toString("hex"), first: args.switches.has("first"), say });
    const machine = new Runner({ config, member, ledger, clock: systemClock, onError: broken, say, onGone: () => watch.cancelledForAbsence() });
    machine.server.on("error", broken);
    machine.start();
    return { machine, member, market: ledger.market };
  } catch (e) {
    if (e instanceof DamagedJournalError || e instanceof MemberError) fail(e.message);
    throw e;
  }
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
  if (!config.reachable || process.stdout.isTTY) return `${link}   (may stop the market and change its phase; keep it to yourself)`;
  const file = joinPath(dir, "operator.link");
  nodeFs.create(file);
  nodeFs.append(file, `${link}\n`);
  return `the link is in ${file}, which ${process.platform === "win32" ? "everybody can read who may read this folder" : "only you can read"}`;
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
