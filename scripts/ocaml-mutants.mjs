// @ts-check
// Usage: npm run ocaml:mutants [-- --file <part of a file name>] [--logs <n>]
// Mutation testing for the OCaml engine (D55): makes one small change at a time in a copy of ocaml/ (< to <=,
// + to -, Buy to Sell, a condition that is always true, ...), builds it, and looks if anything notices. First the
// random logs of the kinds that `npm run ocaml:diff` uses (--logs, default 60, with both books), then the OCaml tests.
// Prints every change that nobody noticed. A change that does not compile is not counted.
// Needs OCaml and a build of the TypeScript engine. Uses only Node's own modules.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalReplay } from "../dist/replay/canonical.js";
import { amendMix } from "../dist/sim/amendMix.js";
import { plainLog } from "../dist/sim/crossCheck.js";
import { haltMix } from "../dist/sim/haltMix.js";
import { randomCommands, randomLog } from "../dist/sim/logText.js";

const DIRS = ["core", "log"];
const WORKERS = 2;
/** A profile that is not "dev": there an unused variable would be an error, and hide what the tests can see. */
const PROFILE = ["--profile", "mutants"];

/** What to look for, and one or more things to put in its place. @type {[RegExp, (string | ((...m: string[]) => string))[]][]} */
const CHANGES = [
  [/ < /g, [" <= "]],
  [/ <= /g, [" < "]],
  [/ > /g, [" >= "]],
  [/ >= /g, [" > "]],
  [/ = /g, [" <> "]],
  [/ \+ /g, [" - "]],
  [/ - /g, [" + "]],
  [/ && /g, [" || "]],
  [/ \|\| /g, [" && "]],
  [/\bnot /g, [""]],
  [/\btrue\b/g, ["false"]],
  [/\bfalse\b/g, ["true"]],
  [/\bmin\b/g, ["max"]],
  [/\bmax\b/g, ["min"]],
  [/\bmin_binding_opt\b/g, ["max_binding_opt"]],
  [/\bBuy\b/g, ["Sell"]],
  [/\bSell\b/g, ["Buy"]],
  [/\bis_some\b/g, ["is_none"]],
  [/\bfst\b/g, ["snd"]],
  [/\bsnd\b/g, ["fst"]],
  [/(?<![\w.])\d+(?![\w.])/g, [(n) => String(Number(n) + 1)]],
  [/\bif (.+?) then\b/g, [() => "if true then", () => "if false then"]],
  [/ when (.+?) ->/g, [() => " when true ->", () => " when false ->"]],
  [/\bList\.rev /g, [""]],
  [/\b(sub|compare) ([\w.]+|\([^()]*\)) ([\w.]+|\([^()]*\))/g, [(_, f, a, b) => `${f} ${b} ${a}`]],
  [/([\w.]+|\([^()]*\)|\[[^[\]]*\]) @ ([\w.]+|\([^()]*\)|\[[^[\]]*\])/g, [(_, a, b) => `${b} @ ${a}`]],
  [/\bDuplicate_order_id\b/g, ["Unknown_order_id"]],
  [/\bUnknown_order_id\b/g, ["Duplicate_order_id"]],
  [/\bPost_only_would_cross\b/g, ["Duplicate_order_id"]],
  [/\bWrong_phase\b/g, ["Outside_auction_limit"]],
  [/\bOutside_auction_limit\b/g, ["Wrong_phase"]],
];

/** @param {string} name @param {number} fallback */
const flag = (name, fallback) => (process.argv.includes(name) ? Number(process.argv[process.argv.indexOf(name) + 1]) : fallback);
const only = process.argv.includes("--file") ? (process.argv[process.argv.indexOf("--file") + 1] ?? "") : "";

/** Positions that are code: not in a comment and not in a string. */
function codeMask(/** @type {string} */ text) {
  const mask = new Array(text.length).fill(true);
  let comment = 0;
  for (let i = 0; i < text.length; i++) {
    const start = i;
    if (text.startsWith("(*", i)) (comment++, i++);
    else if (comment > 0 && text.startsWith("*)", i)) (comment--, i++);
    else if (comment === 0 && text[i] === '"') while (text[++i] !== '"') if (text[i] === "\\") i++;
      else;
    else if (comment === 0 && text.startsWith("{|", i)) i = text.indexOf("|}", i) + 1;
    else if (comment === 0) continue;
    mask.fill(false, start, i + 1);
  }
  return mask;
}

/** @typedef {{ file: string, line: number, before: string, after: string, text: string }} Mutant */

/** @returns {Mutant[]} */
function mutantsOf(/** @type {string} */ file) {
  const text = readFileSync(join("ocaml", file), "utf8");
  const mask = codeMask(text);
  const out = [];
  for (const [what, by] of CHANGES) {
    for (const m of text.matchAll(what)) {
      if (!mask.slice(m.index, m.index + m[0].length).every(Boolean)) continue;
      for (const b of by) {
        const after = typeof b === "string" ? b : b(...m);
        if (after === m[0]) continue;
        const line = text.slice(0, m.index).split("\n").length;
        const changed = text.slice(0, m.index) + after + text.slice(m.index + m[0].length);
        out.push({ file, line, before: (text.split("\n")[line - 1] ?? "").trim(), after: (changed.split("\n")[line - 1] ?? "").trim(), text: changed });
      }
    }
  }
  return out;
}

/** Run a program; resolves to its exit code (-1 after the time limit) and its output. */
const run = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string} */ cwd, ms = 60_000) =>
  new Promise((/** @type {(r: { code: number, out: string }) => void} */ done) => {
    const p = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), ms);
    p.on("close", (code) => (clearTimeout(timer), done({ code: code ?? -1, out })));
  });

const logCount = flag("--logs", 60);
const work = mkdtempSync(join(tmpdir(), "sequitur-mutants-"));
const logs = Array.from({ length: logCount }, (_, i) => {
  // Of every four, one is about orders that are changed while they are filled (D87), and one about halts and mass cancels (D88).
  const text = i % 4 === 2 ? plainLog(amendMix(i + 1, 150)) : i % 4 === 3 ? plainLog(haltMix(i + 1, 150)) : randomLog(i + 1, randomCommands(i + 1, 150, i % 2 === 0));
  const file = join(work, `${i + 1}.ndjson`);
  writeFileSync(file, text);
  return { file, expected: canonicalReplay(text, 1) };
});

/** @returns {Promise<"does not compile" | "random logs" | "ocaml tests" | "nobody">} */
async function whoNotices(/** @type {string} */ dir) {
  if ((await run("dune", ["build", "--root", ".", ...PROFILE, "bin/replay.exe"], dir, 300_000)).code !== 0) return "does not compile";
  for (const { file, expected } of logs) {
    for (const flags of [[], ["--reference"]]) {
      if ((await run("_build/default/bin/replay.exe", [file, "--every", "1", ...flags], dir, 5_000)).out !== expected) return "random logs";
    }
  }
  return (await run("dune", ["test", "--root", ".", ...PROFILE], dir, 300_000)).code === 0 ? "nobody" : "ocaml tests";
}

const files = DIRS.flatMap((d) => readdirSync(join("ocaml", d)).filter((f) => f.endsWith(".ml")).map((f) => join(d, f))).filter((f) => f.includes(only));
const queue = files.flatMap(mutantsOf);
const total = queue.length;
/** @type {Map<string, Record<string, number>>} */
const counts = new Map(files.map((f) => [f, {}]));
/** @type {Mutant[]} */
const missed = [];

async function worker(/** @type {number} */ n) {
  const dir = join(work, `ocaml${n}`);
  cpSync("ocaml", dir, { recursive: true, filter: (f) => !f.includes("_build") });
  const first = await whoNotices(dir);
  if (first !== "nobody") throw new Error(`the unchanged engine fails: ${first}`);
  for (let m = queue.shift(); m !== undefined; m = queue.shift()) {
    const target = join(dir, m.file);
    const original = readFileSync(target, "utf8");
    writeFileSync(target, m.text);
    const who = await whoNotices(dir);
    writeFileSync(target, original);
    const c = counts.get(m.file) ?? {};
    c[who] = (c[who] ?? 0) + 1;
    if (who === "nobody") missed.push(m);
    if (process.stdout.isTTY) process.stdout.write(`\r${total - queue.length} of ${total}`);
  }
}

if (spawnSync("dune", ["--version"]).status !== 0) {
  console.error("error: needs OCaml and dune, see docs/ocaml.md");
  process.exit(2);
}
try {
  await Promise.all(Array.from({ length: WORKERS }, (_, n) => worker(n)));
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(`\n${"file".padEnd(28)}  noticed by random logs  by ocaml tests  by nobody  (does not compile)`);
for (const [file, c] of counts) console.log(`${file.padEnd(28)}  ${String(c["random logs"] ?? 0).padStart(22)}  ${String(c["ocaml tests"] ?? 0).padStart(14)}  ${String(c["nobody"] ?? 0).padStart(9)}  ${String(c["does not compile"] ?? 0).padStart(18)}`);
missed.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
for (const m of missed) console.log(`\n${m.file}:${m.line}\n  - ${m.before}\n  + ${m.after}`);
