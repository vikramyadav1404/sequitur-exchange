// Usage: npm run cluster -- init --nodes host:port,host:port,host:port [--out <dir>]
//            makes the files of a new cluster: <dir>/1/cluster.json, 2, 3, and operator/cluster.json. Each machine gets its own, and nobody else
//        npm run cluster -- state [--config <file>]           what the three machines say about themselves
//        npm run cluster -- lead <1|2|3> [--config <file>]    make this machine the leader
//            --alone   only if both others are new and empty: for the very first start, and after two machines have burned at once
//        npm run cluster -- trust <1|2|3> [--config <file>]   the disk of this machine is the newest one that it had: nobody has put an old copy back.
//            Only needed if it has started again and another machine is gone for good, so that nobody else can say it (D90)
// The operator's program (D84). It asks and shows; what is allowed, the machines decide themselves. The guide is docs/cluster.md.

import { randomBytes } from "node:crypto";
import { newCluster, parseConfig, type Address, type ClusterConfig } from "../cluster/config.js";
import { PeerLinks } from "../cluster/link.js";
import { NODES, type NodeNr, type State } from "../cluster/member.js";
import type { LeadReply, TrustReply } from "../cluster/runner.js";
import { joinPath } from "../storage/fs.js";
import { nodeFs } from "../storage/nodeFs.js";
import { fail, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["nodes", "out", "config"], ["alone"]);
const [what, which] = args.positional;

if (what === "init") init();
else if (what === "state") await state();
else if (what === "lead") await lead();
else if (what === "trust") await trust();
else fail("say what to do: init, state, lead <machine> or trust <machine>. See docs/cluster.md");

function init(): void {
  const nodes = (args.flags.get("nodes") ?? "").split(",").map((text): Address => {
    const m = /^(.+):(\d+)$/.exec(text.trim());
    return m === null ? fail("--nodes needs three addresses that the machines can reach, for example 10.0.0.1:7001,10.0.0.2:7001,10.0.0.3:7001") : { host: m[1] as string, port: Number(m[2]) };
  });
  if (nodes.length !== 3) fail(`a cluster has three machines, and --nodes has ${nodes.length}`);
  const out = args.flags.get("out") ?? "cluster";
  if (nodeFs.list(out).length > 0) fail(`${out} is not empty. These files are the keys of a cluster, so nothing is overwritten. Choose another --out`);
  for (const [who, config] of Object.entries(newCluster(nodes, (n) => randomBytes(n).toString("hex")))) {
    const dir = joinPath(out, who);
    const file = joinPath(dir, "cluster.json");
    nodeFs.mkdir(dir);
    nodeFs.create(file);
    nodeFs.append(file, `${JSON.stringify(config, undefined, 2)}\n`);
    nodeFs.fsync(file);
    const checked = parseConfig(nodeFs.read(file) as string);
    if (!checked.ok) fail(checked.error);
    console.log(file);
  }
  console.log("\nEach file has secret keys. Bring each one to its machine, over a way that you trust, and delete it here. Then:");
  console.log("  machine 1:   npm run serve -- --cluster cluster.json --dir <empty folder, or a market that you have> --first");
  console.log("  2 and 3:     npm run serve -- --cluster cluster.json --dir <empty folder>");
  console.log("  operator:    npm run cluster -- lead 1 --alone --config operator/cluster.json");
}

function config(): ClusterConfig {
  const file = args.flags.get("config") ?? "cluster/operator/cluster.json";
  const text = nodeFs.read(file) ?? fail(`there is no file ${file}. Say where the operator's file is with --config`);
  const c = parseConfig(text);
  return c.ok ? c.value : fail(`${file}: ${c.error}`);
}

async function ask(links: PeerLinks): Promise<(State | string)[]> {
  return Promise.all(NODES.map((n) => links.ask(n, "/state", {}, 2_000).then((s) => s as State, (e: Error) => e.message)));
}

function show(states: readonly (State | string)[]): void {
  const known = states.filter((s) => typeof s !== "string");
  const term = Math.max(0, ...known.map((s) => s.term));
  const newest = known.reduce((a: State | undefined, s) => (a === undefined || s.last.t > a.last.t || (s.last.t === a.last.t && s.last.i > a.last.i) ? s : a), undefined);
  states.forEach((s, k) => {
    if (typeof s === "string") return console.log(`machine ${k + 1}: NO ANSWER   ${s}`);
    const old = s.role === "leader" && s.term < term ? "   (an old one: another machine knows a newer term, so it can't confirm anything)" : "";
    const behind = newest === undefined || newest.last.i === s.last.i ? "" : `, ${newest.last.i - s.last.i} entries behind machine ${newest.node}`;
    const why = s.why === undefined ? "" : `\n           ${s.why}`;
    // It has started again, and only the others can tell if its directory is an old copy (D90).
    const unsure = s.role !== "unsure" ? "" : `\n           it does not count until machine ${(s.waitsFor ?? []).join(" and ")} has answered it. Is that one gone for good? docs/cluster.md, "A machine is unsure"`;
    const less = s.less === undefined ? "" : `\n           another machine had entries up to ${s.less.i} of term ${s.less.t} when it started, so it does not vote for anybody with less`;
    console.log(`machine ${k + 1}: ${s.role}${old}   term ${s.term}, last entry ${s.last.i} of term ${s.last.t}, committed ${s.commit}, events ${s.events}${behind}${why}${unsure}${less}`);
  });
  const leaders = known.filter((s) => s.role === "leader" && s.term === term);
  const count = known.filter((s) => s.role === "leader" || s.role === "follower").length;
  const [leader] = leaders;
  console.log("");
  if (leader === undefined) console.log("NO LEADER: no order is confirmed. Choose the machine with the newest entries:  npm run cluster -- lead <machine>");
  else if (count < 2) console.log(`NO QUORUM: machine ${leader.node} leads, but no other machine that counts answers, so no order is confirmed.`);
  else console.log(`machine ${leader.node} leads in term ${term}. ${count} of 3 machines count; 2 are needed.${count === 2 ? " IF ONE MORE IS LOST, THE MARKET STOPS. Bring the third one back." : ""}`);
  const same = known.filter((s) => s.check !== undefined && known.some((o) => o.check?.seq === s.check?.seq && o.check?.stateHash !== s.check?.stateHash));
  if (same.length > 0) console.log(`THE STATES DIFFER after event ${same[0]?.check?.seq}: machines ${same.map((s) => s.node).join(", ")}. See docs/cluster.md, "A machine is in quarantine".`);
}

async function state(): Promise<void> {
  const links = new PeerLinks(config());
  const states = await ask(links);
  show(states);
  links.close();
  process.exitCode = states.some((s) => typeof s !== "string" && s.role === "leader") ? 0 : 1;
}

function machine(): NodeNr {
  const nr = Number(which) as NodeNr;
  return NODES.includes(nr) ? nr : fail(`${what} needs the number of a machine: 1, 2 or 3`);
}

async function trust(): Promise<void> {
  const nr = machine();
  const links = new PeerLinks(config());
  const r = (await links.ask(nr, "/trust", {}, 10_000).catch((e: Error) => fail(e.message))) as TrustReply;
  console.log(r.why === undefined ? `machine ${nr} counts from now on, with what is on its disk. If that is an old copy after all, confirmed orders can get lost.\n` : `${r.why}\n`);
  show(await ask(links));
  links.close();
  process.exitCode = r.why === undefined ? 0 : 1;
}

async function lead(): Promise<void> {
  const nr = machine();
  const links = new PeerLinks(config());
  const r = (await links.ask(nr, "/lead", { alone: args.switches.has("alone") }, 30_000).catch((e: Error) => fail(e.message))) as LeadReply;
  for (const why of new Set(r.why)) console.log(`  ${why}`);
  if (!r.leader) console.log(`machine ${nr} does not lead. Nothing is lost; ask again, or ask the machine that has more.\n`);
  else if (!r.ready) console.log(`machine ${nr} was elected for term ${r.state.term}, but its first entry is not confirmed yet. Look again in a moment.\n`);
  else console.log(`machine ${nr} leads in term ${r.state.term}, and its first entry is confirmed.\n`);
  show(await ask(links));
  links.close();
  process.exitCode = r.leader && r.ready ? 0 : 1;
}
