// @ts-check
// Usage: npm run tla                     check the model, then check that every broken variant fails
//    or: npm run tla -- --skip <step>    run one broken variant and print its counterexample (exit code 1)
// Model checks spec/Recovery.tla with TLC. Needs Java 11 or newer. The TLA+ tools are downloaded once to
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
const INVARIANT_BROKEN = 12; // TLC's exit code

const model = readFileSync("spec/Recovery.tla", "utf8");
const config = readFileSync("spec/Recovery.cfg", "utf8");
/** @type {{ skip: string, breaks: string }[]} */
const variants = JSON.parse(readFileSync("spec/variants.json", "utf8"));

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
function runTlc(/** @type {string} */ cfg) {
  const dir = mkdtempSync(join(tmpdir(), "sequitur-tla-"));
  try {
    writeFileSync(join(dir, "Recovery.tla"), model);
    writeFileSync(join(dir, "Recovery.cfg"), cfg);
    const jar = join(process.cwd(), JAR);
    const args = ["-XX:+UseParallelGC", `-Djava.io.tmpdir=${dir}`, "-cp", jar, "tlc2.TLC", "-workers", "auto", "-coverage", "1", "-difftrace", "Recovery.tla"];
    const r = spawnSync("java", args, { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 });
    return { status: r.status, output: r.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The configuration of a broken variant: one step left out, and only the invariant that this has to break. */
function brokenConfig(/** @type {{ skip: string, breaks: string }} */ v) {
  const cfg = config.replace("Skip = {}", `Skip = {"${v.skip}"}`).replace(/INVARIANTS[\s\S]*$/, `INVARIANT ${v.breaks}\n`);
  if (!cfg.includes(v.skip)) fail("spec/Recovery.cfg has no line `Skip = {}`");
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

await getTools();
const argv = process.argv.slice(2);

if (argv.length > 0) {
  const v = argv[0] === "--skip" && argv.length === 2 ? variants.find((x) => x.skip === argv[1]) : undefined;
  if (v === undefined) fail(`usage: npm run tla [-- --skip <step>], where <step> is one of ${variants.map((x) => x.skip).join(", ")}`);
  const r = runTlc(brokenConfig(v));
  if (r.status !== INVARIANT_BROKEN) fail(`expected ${v.breaks} to fail, TLC says:\n${r.output}`);
  const policy = /^\/\\ policy = (\d+)/m.exec(r.output)?.[1]; // chosen in the first state
  console.log(`without the step "${v.skip}", ${v.breaks} is false after these steps (policy = ${policy}):\n${counterexample(r.output).join("\n")}`);
  process.exit(1);
}

let problems = 0;
const real = runTlc(config);
const unused = unusedActions(real.output).filter((a) => a !== "CarryOnAfterFailedFsync"); // broken variant only
if (real.status !== 0) {
  problems++;
  console.log(`the model FAILED:\n${real.output}`);
} else if (unused.length > 0 || states(real.output) === undefined) {
  problems++;
  console.log(`the model never does: ${unused.join(", ")}`);
} else {
  console.log(`model: every invariant holds in all ${states(real.output)} states; every action was taken`);
}
for (const v of variants) {
  const r = runTlc(brokenConfig(v));
  const ok = r.status === INVARIANT_BROKEN && r.output.includes(`Invariant ${v.breaks} is violated`);
  if (!ok) problems++;
  console.log(ok ? `without "${v.skip}": ${v.breaks} fails after ${counterexample(r.output).length} steps, as it should` : `without "${v.skip}": NO counterexample for ${v.breaks}\n${r.output}`);
}
console.log(problems === 0 ? "\nall as expected; see a counterexample with: npm run tla -- --skip <step>" : `\n${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
