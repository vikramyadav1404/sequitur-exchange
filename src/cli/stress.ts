// Usage: npm run stress [-- --events <n>] [--outputs <n>] [--kills <n>] [--garbage <MB>] [--heap <MB>]
// What happens to a market with a very long log and very large events when things go wrong, with real processes on a real disk:
//   - a log with --events events (default 3900000) is opened again and again, in a heap of only --heap MB (default 256), and goes on
//   - one event has --outputs outputs (default 130000); the process dies before anybody gets the answer
//   - the process is killed --kills times (default 40) while it writes large snapshots
//   - the process runs out of memory
//   - behind the log there are --garbage MB (default 600) of zeros, or of a line without an end
// After every one of them the market has to have every event that was confirmed, and exactly the state that the same commands give in an
// engine that nothing ever happened to. Everything but the moment of a kill comes from seeds. Exit code 1 if anything is wrong.
// The same faults in small, at every possible moment, are in `npm run sim` and in test/storage.

import { spawn, spawnSync } from "node:child_process";
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { longStream, writeLongLog } from "../bench/longLog.js";
import { initialState, stepInPlace, type EngineState } from "../engine/engine.js";
import { DurableExchange } from "../exchange/durableExchange.js";
import { stateHash } from "../replay/replay.js";
import { LARGE_EVENTS } from "../sim/largeEvents.js";
import { joinPath } from "../storage/fs.js";
import { nodeFs } from "../storage/nodeFs.js";
import { DamagedLogError, LOG_NAME, recover } from "../storage/recovery.js";
import type { EngineCommand, SeqNo } from "../domain/types.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["events", "outputs", "kills", "garbage", "heap", "part", "of"]);
const events = intFlag(args, "events") ?? 3_900_000;
const outputs = intFlag(args, "outputs") ?? 130_000;
const kills = intFlag(args, "kills") ?? 40;
const garbage = intFlag(args, "garbage") ?? 600;
const heap = intFlag(args, "heap") ?? 256;
const clock = { now: () => 0 };
const PRIMED = 70_000; // events that the market of the kills begins with, so that its snapshots are large

const open = (dir: string) => DurableExchange.open(nodeFs, dir, clock, { durability: { kind: "per-event" }, snapshotEvery: 40 });

/** The state after the first `count` commands of `next`, from an engine that never had a disk. */
function untouched(next: () => EngineCommand | undefined, count: number): string {
  let state: EngineState = initialState();
  for (let seq = 1; seq <= count; seq++) state = stepInPlace(state, { seq: seq as SeqNo, ts: 0, command: next() as EngineCommand }).state;
  return stateHash(state);
}

/** Run in a process of their own. */
const PARTS: Record<string, (dir: string) => void> = {
  /** Open the market, say how it is, and go on with a few more events. */
  open: (dir) => {
    const ex = DurableExchange.open(nodeFs, dir, clock, { durability: { kind: "none" } });
    const { lastSeq } = ex.current();
    console.log(`${lastSeq} ${stateHash(ex.current())} ${process.resourceUsage().maxRSS}`);
    const next = longStream();
    for (let i = 0; i < lastSeq; i++) next();
    for (let i = 0; i < 100; i++) ex.submit(next());
    ex.flush();
  },
  /** One command after the other, until somebody ends this process. Every event is confirmed after it is on the disk. */
  write: (dir) => {
    const ex = open(dir);
    const next = longStream();
    for (let i = 0; i < ex.current().lastSeq; i++) next();
    for (;;) writeSync(1, `${ex.submit(next()).event.seq}\n`);
  },
  /** The same, but it never gives memory back. */
  hoard: (dir) => {
    const ex = open(dir);
    const next = longStream();
    const all: unknown[] = [];
    for (let i = 0; i < ex.current().lastSeq; i++) next();
    for (;;) {
      writeSync(1, `${ex.submit(next()).event.seq}\n`);
      all.push(Array.from({ length: 1_000 }, () => ({ more: Math.random() })));
    }
  },
  /** The last event is in the log, and nobody gets an answer. */
  sweep: (dir) => {
    const ex = DurableExchange.open(nodeFs, dir, clock, { durability: { kind: "none" } });
    for (const c of LARGE_EVENTS["sweep"]?.(outputs) ?? []) ex.submit(c);
    process.kill(process.pid, "SIGKILL");
  },
};

const part = args.flags.get("part");
if (part !== undefined) (PARTS[part] ?? fail(`there is no part ${part}`))(args.flags.get("of") ?? fail("--of <dir>"));
else await main();

async function main(): Promise<void> {
  const root = mkdtempSync(joinPath(os.tmpdir(), "sequitur-stress-"));
  let wrong = 0;
  const check = (good: boolean, what: string): void => {
    console.log(`${good ? "ok   " : "WRONG"} ${what}`);
    if (!good) wrong++;
  };
  const self = (mb: number, name: string, dir: string): string[] => [`--max-old-space-size=${mb}`, fileURLToPath(import.meta.url), "--part", name, "--of", dir, "--outputs", String(outputs)];
  const empty = (name: string): string => {
    nodeFs.mkdir(joinPath(root, name));
    return joinPath(root, name);
  };
  /** Start a part that confirms events, and end it after a while, or wait until it ends by itself. Returns the last event that was confirmed. */
  const confirmed = (mb: number, name: string, dir: string, endAfter?: number): Promise<{ last: number; signal: string | null }> =>
    new Promise((done) => {
      const p = spawn(process.execPath, self(mb, name, dir), { stdio: ["ignore", "pipe", "ignore"] });
      let end = "";
      let timer: NodeJS.Timeout | undefined;
      p.stdout.on("data", (d) => {
        if (endAfter !== undefined) timer ??= setTimeout(() => p.kill("SIGKILL"), endAfter);
        end = (end + String(d)).slice(-100);
      });
      p.on("close", (_code, signal) => done({ last: Number(end.slice(0, end.lastIndexOf("\n")).split("\n").at(-1) ?? 0), signal }));
    });

  // ---------- a long log ----------
  const long = empty("long");
  const log = joinPath(long, LOG_NAME);
  writeLongLog(nodeFs, log, events);
  const want = [0, 1, 2].map((k) => events + 100 * k);
  const hashes = want.map((count) => untouched(longStream(), count));
  want.forEach((count, k) => {
    const r = spawnSync(process.execPath, self(heap, "open", long), { encoding: "utf8" });
    const [seq, hash, memory] = r.stdout.trim().split(" ");
    check(r.status === 0 && Number(seq) === count && hash === hashes[k], `start ${k + 1} of a log with ${count} events (${Math.round(statSync(log).size / 2 ** 20)} MB) in a heap of ${heap} MB: ${r.status === 0 ? `the right state, highest memory ${Math.round(Number(memory) / 1024)} MB` : r.stderr.slice(0, 300)}`);
  });

  // ---------- one event with very many outputs ----------
  const sweep = empty("sweep");
  const r = spawnSync(process.execPath, self(1_024, "sweep", sweep), { encoding: "utf8" });
  const list = LARGE_EVENTS["sweep"]?.(outputs) ?? [];
  let at = 0;
  const whole = untouched(() => list[at++], list.length);
  for (let k = 1; k <= 3; k++) {
    const ex = open(sweep);
    check(r.signal === "SIGKILL" && ex.current().lastSeq === list.length && stateHash(ex.current()) === whole, `start ${k} after a process died with an event of ${outputs + 1} outputs`);
  }

  // ---------- killed, and out of memory ----------
  for (const name of ["killed", "out of memory"] as const) {
    const dir = empty(name.replaceAll(" ", "-"));
    writeLongLog(nodeFs, joinPath(dir, LOG_NAME), PRIMED);
    let lost = 0;
    let differs = 0;
    let died = 0;
    let last = PRIMED;
    const times = name === "killed" ? kills : 3;
    for (let k = 0; k < times; k++) {
      const end = name === "killed" ? await confirmed(1_024, "write", dir, 20 + ((k * 37) % 400)) : await confirmed(64, "hoard", dir);
      if (end.signal !== null) died++;
      const { state } = recover(nodeFs, dir);
      if (state.lastSeq < Math.max(end.last, last)) lost++;
      if (stateHash(state) !== untouched(longStream(), state.lastSeq)) differs++;
      last = state.lastSeq;
    }
    const unfinished = nodeFs.list(dir).filter((f) => f.endsWith(".tmp")).length;
    check(died === times && lost === 0 && differs === 0, `${name}, ${times} times: ${last - PRIMED} more events, ${unfinished} of them left an unfinished snapshot behind, confirmed events missing ${lost} times, another state ${differs} times`);
  }

  // ---------- something very long that is no record ----------
  for (const [what, byte] of [["zeros", 0], ["a line without an end", 0x78]] as const) {
    const dir = empty(what.replaceAll(" ", "-"));
    const path = joinPath(dir, LOG_NAME);
    writeLongLog(nodeFs, path, 1_000);
    const good = statSync(path).size;
    const fd = openSync(path, "r+");
    if (byte === 0) ftruncateSync(fd, good + garbage * 2 ** 20); // reads as zeros
    else for (let mb = 0; mb < garbage; mb++) writeSync(fd, Buffer.alloc(2 ** 20, byte), 0, 2 ** 20, good + mb * 2 ** 20);
    closeSync(fd);
    let refused = false;
    try {
      recover(nodeFs, dir);
    } catch (e) {
      refused = e instanceof DamagedLogError;
    }
    const r2 = refused ? recover(nodeFs, dir, { acceptLoss: true }) : undefined;
    const kept = r2?.keptIn === undefined ? 0 : statSync(joinPath(dir, r2.keptIn)).size;
    check(refused && r2?.state.lastSeq === 1_000 && kept === garbage * 2 ** 20, `${garbage} MB of ${what} behind a log: refused; with the loss accepted all ${r2?.state.lastSeq} events are there, and what was cut off is kept`);
    rmSync(dir, { recursive: true });
  }

  rmSync(root, { recursive: true });
  console.log(wrong === 0 ? "\nall good" : `\n${wrong} WRONG`);
  if (wrong > 0) process.exit(1);
}
