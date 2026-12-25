// Usage: npm run ocaml:diff [-- --logs <n> --seed <first> --events <n>]   the sample log, then n random logs
//    or: npm run ocaml:diff -- <log>                                       only this log
// Replays every log with this engine and with the OCaml one (ocaml/), there once with the real order book and once
// with the reference book, and compares what they print, byte for byte (D54). By default 200 logs from seed 1 with
// 200 events each, from five mixes of random commands (D71, D87, D88, D92), and then a few events with very many outputs (D65).
// Exit code 1 if anything differs. Needs OCaml: see docs/ocaml.md.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAmends, checkHalts, checkMix, checkSeed, compareReplays, plainLog, type Difference, type OtherEngine } from "../sim/crossCheck.js";
import { filledAgain } from "../sim/amendMix.js";
import { LARGE_EVENTS } from "../sim/largeEvents.js";
import { nodeFs } from "../storage/nodeFs.js";
import { fail, intFlag, parseArgs } from "./args.js";

const RUNNER = join("ocaml", "_build", "default", "bin", "replay.exe");
const SAMPLE = "examples/sample.ndjson";
const CHECKPOINTS = "examples/sample.checkpoints.ndjson";
/** More outputs than a call can have arguments. The reference book is not made for that, so it gets fewer. */
const MANY = 130_000;
const FEWER = 300;

const args = parseArgs(process.argv.slice(2), ["logs", "seed", "events"]);
const [path, ...others] = args.positional;
if (others.length > 0 || (path !== undefined && args.flags.size > 0)) fail("usage: ocaml:diff [<log>] or [--logs <n>] [--seed <first>] [--events <n>]");
const logs = intFlag(args, "logs") ?? 200;
const start = intFlag(args, "seed") ?? 1;
const events = intFlag(args, "events") ?? 200;
if (!nodeFs.list(join("ocaml", "_build", "default", "bin")).includes("replay.exe")) fail(`no ${RUNNER}: run dune build --root ocaml`);

const dir = mkdtempSync(join(tmpdir(), "sequitur-ocaml-"));
const read = (file: string): string => nodeFs.read(file) ?? fail(`no such file: ${file}`);

const ocaml =
  (...flags: string[]): OtherEngine =>
  (text, every) => {
    const file = join(dir, "log.ndjson");
    writeFileSync(file, text);
    const r = spawnSync(RUNNER, [file, "--every", String(every), ...flags], { encoding: "utf8", maxBuffer: 1 << 30 });
    if (r.error !== undefined) fail(`can't run ${RUNNER}: ${r.error.message}`);
    return r.stdout; // after a damaged record the exit code is 1, but everything before it is printed
  };
const ENGINES = [["real", ocaml()], ["reference", ocaml("--reference")]] as const;
const checkOut = (seed: number, n: number, engine: OtherEngine) => checkHalts(seed, n, engine, true);
const MIXES = [["", checkSeed], [", the other mix", checkMix], [", amended orders", checkAmends], [", halts", checkHalts], [", disabled traders", checkOut]] as const;
const CHECKS = MIXES.flatMap(([mix, checkOne]) => ENGINES.map(([book, engine]) => [mix, checkOne, book, engine] as const));

let failed = 0;
function report(what: string, book: string, d: Difference): void {
  failed++;
  console.log(`\n${what} DIFFERS (OCaml with the ${book} book) at line ${d.line}:`);
  console.log(`  typescript ${d.ours ?? "(nothing)"}`);
  console.log(`  ocaml      ${d.theirs ?? "(nothing)"}`);
}

function checkFile(file: string): void {
  const text = read(file);
  for (const [book, engine] of ENGINES) {
    const d = compareReplays(text, engine, 25);
    if (d !== undefined) report(file, book, d);
  }
}

try {
  if (path !== undefined) checkFile(path);
  else {
    checkFile(SAMPLE);
    // Also the committed checkpoints: both engines could have changed in the same way.
    const printed = ocaml()(read(SAMPLE), 25).split("\n");
    const saved = read(CHECKPOINTS).trim().split(/\r?\n/); // Git on Windows checks text files out with "\r\n"
    const missing = saved.filter((line) => !printed.includes(line));
    if (missing.length > 0) {
      failed++;
      console.log(`${SAMPLE}: OCaml does not give the saved checkpoint ${missing[0]}`);
    } else console.log(`${SAMPLE}: all ${saved.length} saved checkpoint(s) match`);

    for (let seed = start; seed < start + logs; seed++) {
      for (const [mix, checkOne, book, engine] of CHECKS) {
        const r = checkOne(seed, events, engine);
        if (r === undefined) continue;
        report(`seed ${seed}${mix}`, book, r);
        if (r.commands === undefined) console.log("the same commands written by our own log writer give no difference: it is about how a record is written");
        else console.log(`shortest list of commands found that still differs (${r.commands.length} of ${events}):\n${r.commands.map((c) => `  ${JSON.stringify(c)}`).join("\n")}`);
        console.log(`run it again: npm run ocaml:diff -- --logs 1 --seed ${seed} --events ${events}`);
      }
    }
    for (const [book, engine] of ENGINES) {
      const d = compareReplays(plainLog(filledAgain()), engine, 1);
      if (d !== undefined) report("an order that has filled more than there are numbers for", book, d);
    }
    for (const [name, make] of Object.entries(LARGE_EVENTS)) {
      for (const [book, engine] of ENGINES) {
        const n = book === "real" ? MANY : FEWER;
        const d = compareReplays(plainLog(make(n)), engine, n);
        if (d !== undefined) report(`large event ${name}, n = ${n}`, book, d);
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (failed > 0) process.exit(1);
if (path !== undefined) console.log(`${path}: no difference`);
else {
  console.log(`random logs, seeds ${start} to ${start + logs - 1}, ${events} events each: no difference`);
  console.log(`events with up to ${MANY} outputs (${Object.keys(LARGE_EVENTS).join(", ")}): no difference`);
}
