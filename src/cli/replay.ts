// Usage:
//   node dist/cli/replay.js <log>                                   final book + state hash + positions
//   node dist/cli/replay.js <log> --until <seq>                     book as it was right after <seq>
//   node dist/cli/replay.js <log> --every <n> --checkpoints-out <f> also write checkpoints (NDJSON)
//   node dist/cli/replay.js <log> --verify <checkpoints> [--every <n>]   compare hashes, report first mismatch

import { renderBook } from "../book/render.js";
import { isHalted } from "../engine/engine.js";
import { PositionProjection, showPosition } from "../projection/positions.js";
import { CheckpointTracker, firstMismatch, replayFile, stateHash, type Checkpoint } from "../replay/replay.js";
import { nodeFs } from "../storage/nodeFs.js";
import { fail, intFlag, outputFile, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["until", "every", "checkpoints-out", "verify"]);
const logPath = args.positional[0];
if (logPath === undefined || args.positional.length > 1) {
  fail("usage: replay <log> [--until <seq>] [--every <n>] [--checkpoints-out <file>] [--verify <file>]");
}

const until = intFlag(args, "until");
const every = intFlag(args, "every") ?? 100;
const out = args.flags.get("checkpoints-out");
const verifyPath = args.flags.get("verify");
// A state hash goes over every id that was ever used, so checkpoints are only made if somebody wants them.
const tracker = out === undefined && verifyPath === undefined ? undefined : new CheckpointTracker(every);
const positions = new PositionProjection(); // and PnL (D35), rebuilt from the log and the replay's outputs alone
let state;
try {
  state = replayFile(
    logPath,
    (event, outputs, now) => {
      positions.apply(event, outputs);
      tracker?.observe(now);
    },
    until,
  );
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
const checkpoints = tracker?.checkpoints ?? [];

console.log(renderBook(state.book.snapshot()));
console.log(`lastSeq:   ${state.lastSeq}`);
console.log(`stateHash: ${stateHash(state)}`);
if (isHalted(state)) console.log(`halted:    since event ${state.haltedAt}`);
for (const [who, since] of state.disabled) console.log(`disabled:  ${who}, since event ${since}`);
const rows = positions.report();
console.log(`positions: ${rows.length === 0 ? "none" : ""}`);
for (const r of rows) console.log(`  ${showPosition(r)}`);

if (out !== undefined) {
  nodeFs.create(outputFile(out));
  nodeFs.append(out, checkpoints.map((c) => JSON.stringify(c) + "\n").join(""));
  console.log(`wrote ${checkpoints.length} checkpoint(s) to ${out}`);
}

if (verifyPath !== undefined) {
  const expected = readCheckpoints(verifyPath);
  const problem = firstMismatch(expected, checkpoints);
  if (problem !== undefined) {
    console.log(`VERIFY FAILED at ${problem}`);
    process.exit(1);
  }
  console.log(`verify OK: all ${expected.length} checkpoint(s) match`);
}

function readCheckpoints(path: string): Checkpoint[] {
  return (nodeFs.read(path) ?? fail(`no such file: ${path}`))
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((line, i) => {
      const v: unknown = JSON.parse(line);
      if (
        typeof v !== "object" || v === null ||
        typeof (v as Record<string, unknown>)["seq"] !== "number" ||
        typeof (v as Record<string, unknown>)["stateHash"] !== "string"
      ) {
        fail(`${path} line ${i + 1}: expected {"seq": number, "stateHash": string}`);
      }
      return v as Checkpoint;
    });
}
