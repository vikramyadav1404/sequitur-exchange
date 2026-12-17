// Usage:
//   node dist/cli/replay.js <log>                                   final book + state hash
//   node dist/cli/replay.js <log> --until <seq>                     book as it was right after <seq>
//   node dist/cli/replay.js <log> --every <n> --checkpoints-out <f> also write checkpoints (NDJSON)
//   node dist/cli/replay.js <log> --verify <checkpoints> [--every <n>]   compare hashes, report first mismatch

import { readFileSync, writeFileSync } from "node:fs";
import { renderBook } from "../book/render.js";
import { firstMismatch, replay, stateHash, type Checkpoint } from "../replay/replay.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["until", "every", "checkpoints-out", "verify"]);
const logPath = args.positional[0];
if (logPath === undefined || args.positional.length > 1) {
  fail("usage: replay <log> [--until <seq>] [--every <n>] [--checkpoints-out <file>] [--verify <file>]");
}

const until = intFlag(args, "until");
const every = intFlag(args, "every") ?? 100;
let result;
try {
  result = replay(logPath, { checkpointEvery: every, ...(until === undefined ? {} : { until }) });
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}

console.log(renderBook(result.state.book.snapshot()));
console.log(`lastSeq:   ${result.state.lastSeq}`);
console.log(`stateHash: ${stateHash(result.state)}`);

const out = args.flags.get("checkpoints-out");
if (out !== undefined) {
  writeFileSync(out, result.checkpoints.map((c) => JSON.stringify(c) + "\n").join(""), "utf8");
  console.log(`wrote ${result.checkpoints.length} checkpoint(s) to ${out}`);
}

const verifyPath = args.flags.get("verify");
if (verifyPath !== undefined) {
  const expected = readCheckpoints(verifyPath);
  const problem = firstMismatch(expected, result.checkpoints);
  if (problem !== undefined) {
    console.log(`VERIFY FAILED at ${problem}`);
    process.exit(1);
  }
  console.log(`verify OK: all ${expected.length} checkpoint(s) match`);
}

function readCheckpoints(path: string): Checkpoint[] {
  return readFileSync(path, "utf8")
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
