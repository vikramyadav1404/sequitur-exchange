// @ts-check
// Usage: npm run tla                     check all models, then check that every broken variant fails
//    or: npm run tla -- --skip <step>    run one broken variant and print its counterexample (exit code 1)
// Model checks spec/Recovery.tla, spec/Matching.tla, spec/Amend.tla and spec/Cluster.tla with TLC. Needs Java 11 or newer. The TLA+ tools are downloaded once to
// .tools/ (not committed) and their SHA-256 is checked before every run. Uses only Node's own modules.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = "1.7.4";
const URL = `https://github.com/tlaplus/tlaplus/releases/download/v${VERSION}/tla2tools.jar`;
const SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
const JAR = join(".tools", `tla2tools-${VERSION}.jar`);
const BROKEN = [12, 13]; // TLC's exit codes: something is not true in a state, or not of a step

/** `with`: other bounds, if the mistake does not show within the usual ones.  @typedef {{ skip: string, breaks: string, with?: Record<string, number | string> }} Variant */
/** @typedef {{ name: string, text: string, config: string, variants: Variant[] }} Model */
/** @returns {Model} */
const read = (/** @type {string} */ name, /** @type {string} */ variants) => ({
  name,
  text: readFileSync(`spec/${name}.tla`, "utf8"),
  config: readFileSync(`spec/${name}.cfg`, "utf8"),
  variants: JSON.parse(readFileSync(`spec/${variants}`, "utf8")),
});
const recovery = read("Recovery", "variants.json");
const matching = read("Matching", "Matching.variants.json");
const amend = read("Amend", "Amend.variants.json");
const cluster = read("Cluster", "Cluster.variants.json");
const models = [recovery, matching, amend, cluster];
/** Other bounds in which the real model of three machines is checked, too. @type {Record<string, number | string>[]} */
const clusterBounds = JSON.parse(readFileSync("spec/Cluster.bounds.json", "utf8"));
/** @param {string} config @param {Record<string, number | string>} [bounds] */
const within = (config, bounds = {}) => Object.entries(bounds).reduce((c, [name, value]) => c.replace(new RegExp(`^  ${name} = .*$`, "m"), `  ${name} = ${value}`), config);
/** Every state that the engine reaches within small bounds, and every step between them; test/engine/smallWorld.test.ts checks the same file. */
const small = JSON.parse(readFileSync("spec/Matching.states.json", "utf8"));
/** The same for one order that is changed while it fills; test/engine/amendWorld.test.ts checks this file. */
const changed = JSON.parse(readFileSync("spec/Amend.states.json", "utf8"));

/** @param {string} message @returns {never} */
function fail(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}

async function getTools() {
  if (spawnSync("java", ["-version"]).status !== 0) fail("Java 11 or newer is needed to run TLC (for example from https://adoptium.net)");
  if (!existsSync(JAR)) {
    console.log(`downloading ${URL}`);
    const answer = await fetch(URL).catch((e) => fail(`download failed: ${e.message}. You can put the file at ${JAR} yourself.`));
    if (!answer.ok) fail(`download failed: HTTP ${answer.status}`);
    mkdirSync(".tools", { recursive: true });
    writeFileSync(JAR, Buffer.from(await answer.arrayBuffer()));
  }
  const got = createHash("sha256").update(readFileSync(JAR)).digest("hex");
  if (got !== SHA256) fail(`${JAR} is not the pinned version ${VERSION}: its SHA-256 is ${got}`);
}

/** Run TLC in a directory of its own, so its state files never end up in the repository. */
function runTlc(/** @type {Model} */ m, cfg = m.config, dump = false) {
  const dir = mkdtempSync(join(tmpdir(), "sequitur-tla-"));
  try {
    writeFileSync(join(dir, `${m.name}.tla`), m.text);
    writeFileSync(join(dir, `${m.name}.cfg`), cfg);
    const jar = join(process.cwd(), JAR);
    const args = ["-XX:+UseParallelGC", `-Djava.io.tmpdir=${dir}`, "-cp", jar, "tlc2.TLC", "-workers", "auto", "-coverage", "1", "-difftrace", ...(dump ? ["-dump", "dot", "all"] : []), `${m.name}.tla`];
    const r = spawnSync("java", args, { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 });
    return { status: r.status, output: r.stdout, dump: dump ? readFileSync(join(dir, "all.dot"), "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The configuration of a broken variant: one step left out, and only the one thing that this has to break. */
function brokenConfig(/** @type {Model} */ m, /** @type {Variant} */ v) {
  const kind = /PROPERTIES\n([\s\S]*)$/.exec(m.config)?.[1]?.includes(v.breaks) ? "PROPERTY" : "INVARIANT";
  const cfg = within(m.config, v.with).replace("Skip = {}", `Skip = {"${v.skip}"}`).replace(/INVARIANTS[\s\S]*$/, `${kind} ${v.breaks}\n`);
  if (!cfg.includes(v.skip)) fail(`spec/${m.name}.cfg has no line \`Skip = {}\``);
  return cfg;
}

/** TLC's counterexample, one entry per step: the action, then the variables it changed. */
function counterexample(/** @type {string} */ output) {
  const states = output.split(/^State (?=\d+: )/m).slice(1);
  return states.slice(1).map((block, i) => {
    const [head = "", ...rest] = block.split("\n");
    const end = rest.findIndex((l) => l.trim() === "");
    const changes = rest.slice(0, end === -1 ? rest.length : end).map((l) => l.trim()).join(" ");
    const action = /<(\w+)/.exec(head)?.[1];
    return `${String(i + 1).padStart(4)}  ${action}\n        ${changes.replace(/^\/\\ /, "").replaceAll(" /\\ ", "\n        ")}`;
  });
}

/** Actions that TLC never took. A model that can't do something proves nothing about it. */
function unusedActions(/** @type {string} */ output) {
  return [...output.matchAll(/^<(\w+) line [^>]*>: \d+:(\d+)$/gm)].filter((m) => m[2] === "0").map((m) => m[1]);
}

const states = (/** @type {string} */ output) => /(\d+) distinct states found, 0 states left/.exec(output)?.[1];

/** The states and steps of a model in the form that the tests of the engine have for the ones of the engine. A step that changes nothing is none. */
function graphOf(/** @type {string} */ dot, /** @type {(text: string) => string} */ stateFrom) {
  /** @type {Map<string, string>} */
  const nodes = new Map();
  for (const [, id = "", label = ""] of dot.matchAll(/^(-?\d+) \[label="(.*?)"(?:,style = filled)?\];?$/gm)) nodes.set(id, stateFrom(label.replaceAll("\\n", "\n").replaceAll("\\\\", "\\").replaceAll('\\"', "")));
  const steps = new Set([...dot.matchAll(/^(-?\d+) -> (-?\d+) /gm)].filter(([, from = "", to = ""]) => nodes.get(from) !== nodes.get(to)).map(([, from = "", to = ""]) => `${nodes.get(from)} ${nodes.get(to)}`));
  return { states: new Set(nodes.values()).size, steps };
}

/** Does TLC come to the states and steps that the engine has? */
function isTheEngine(/** @type {ReturnType<typeof graphOf>} */ found, /** @type {{ states: number, steps: number, sha256: string }} */ engine, /** @type {string} */ what, /** @type {string} */ file) {
  const same = found.states === engine.states && found.steps.size === engine.steps && createHash("sha256").update([...found.steps].sort().join("\n")).digest("hex") === engine.sha256;
  console.log(`${what}: ${found.states} states and ${found.steps.size} steps, ${same ? "the same ones that the engine has" : `NOT the ones that the engine has (spec/${file})`}`);
  return same;
}

const variable = (/** @type {string} */ text, /** @type {string} */ name) => new RegExp(`^/\\\\ ${name} = ([\\s\\S]*?)(?=^/\\\\ |(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";

function amendState(/** @type {string} */ text) {
  const [left, filled, whole, most, sent] = ["left", "filled", "whole", "most", "sent"].map((name) => Number(variable(text, name)));
  const wire = [...variable(text, "wire").matchAll(/\[([^\]]*)\]/g)].map(([, r = ""]) => ["number", "total"].map((f) => Number(new RegExp(`${f} \\|-> (\\d+)`).exec(r)?.[1])));
  return JSON.stringify([left, filled, whole, most, wire.sort(([a = 0], [b = 0]) => a - b), sent]);
}

function matchingState(/** @type {string} */ text) {
  const value = (/** @type {string} */ name) => variable(text, name);
  const records = (/** @type {string} */ name, /** @type {string[]} */ fields) =>
    [...value(name).matchAll(/\[([^\]]*)\]/g)].map((m) => {
      const all = new Map((m[1] ?? "").split(",").map((x) => /** @type {[string, string]} */ (x.split("|->").map((y) => y.trim()))));
      return fields.map((f) => (/^\d+$/.test(all.get(f) ?? "") ? Number(all.get(f)) : all.get(f)));
    });
  const book = records("book", ["id", "who", "side", "price", "qty"]);
  const trades = records("trades", ["maker", "taker", "buyer", "seller", "price", "qty"]);
  return JSON.stringify([book, (value("pos").match(/-?\d+/g) ?? []).map(Number), Number(value("limit")), Number(value("sent")), trades]);
}

await getTools();
const argv = process.argv.slice(2);

if (argv.length > 0) {
  const all = models.flatMap((m) => m.variants.map((v) => ({ m, v })));
  const chosen = argv[0] === "--skip" && argv.length === 2 ? all.find((x) => x.v.skip === argv[1]) : undefined;
  if (chosen === undefined) fail(`usage: npm run tla [-- --skip <step>], where <step> is one of ${all.map((x) => x.v.skip).join(", ")}`);
  const { m, v } = chosen;
  const r = runTlc(m, brokenConfig(m, v));
  if (r.status === null || !BROKEN.includes(r.status)) fail(`expected ${v.breaks} to fail, TLC says:\n${r.output}`);
  const first = /^\/\\ ((?:policy|limit|whole) = \d+)/m.exec(r.output); // chosen in the first state
  console.log(`without the step "${v.skip}", ${v.breaks} is false after these steps${first === null ? "" : ` (${first[1]})`}:\n${counterexample(r.output).join("\n")}`);
  process.exit(1);
}

let problems = 0;
for (const m of models) {
  const real = runTlc(m);
  let unused = unusedActions(real.output).filter((a) => a !== "CarryOnAfterFailedFsync"); // broken variant only
  for (const bounds of m === cluster && real.status === 0 ? clusterBounds : []) {
    const more = runTlc(m, within(m.config, bounds));
    unused = unused.filter((a) => unusedActions(more.output).includes(a));
    if (more.status !== 0) problems++;
    console.log(`${m.name}, ${JSON.stringify(bounds)}: ${more.status === 0 ? `everything holds in all ${states(more.output)} states` : `FAILED:\n${more.output}`}`);
  }
  if (real.status !== 0) {
    problems++;
    console.log(`${m.name}: the model FAILED:\n${real.output}`);
  } else if (unused.length > 0 || states(real.output) === undefined) {
    problems++;
    console.log(`${m.name}: the model never does: ${unused.join(", ")}`);
  } else {
    console.log(`${m.name}: everything holds in all ${states(real.output)} states; every action was taken`);
  }
  for (const v of m.variants) {
    const r = runTlc(m, brokenConfig(m, v));
    const ok = r.status !== null && BROKEN.includes(r.status) && new RegExp(`(Invariant|property) ${v.breaks} is violated`).test(r.output);
    if (!ok) problems++;
    console.log(ok ? `without "${v.skip}": ${v.breaks} fails after ${counterexample(r.output).length} steps, as it should` : `without "${v.skip}": NO counterexample for ${v.breaks}\n${r.output}`);
  }
}
const matched = graphOf(runTlc(matching, matching.config.replace(/MaxOrders = \d+/, `MaxOrders = ${small.orders}`), true).dump, matchingState);
if (!isTheEngine(matched, small, `Matching, with ${small.orders} orders`, "Matching.states.json")) problems++;
if (!isTheEngine(graphOf(runTlc(amend, amend.config, true).dump, amendState), changed, "Amend", "Amend.states.json")) problems++;
console.log(problems === 0 ? "\nall as expected; see a counterexample with: npm run tla -- --skip <step>" : `\n${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
