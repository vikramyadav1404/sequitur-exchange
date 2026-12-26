// Usage: node dist/cli/chain.js <dir or log> [--expect <seq>:<sha256>]
// Is this the log that was written (D97)? Says what the SHA-256 of the log is, and compares the log with `log.chain` next to it. Only reads, so the market may be
// open. With --expect it also compares the log with a head that somebody has kept in another place, for example the line that the server
// prints when it stops. Ends with 1 if something is not as it was.

import { statSync } from "node:fs";
import { dirname } from "node:path";
import { nodeFs } from "../storage/nodeFs.js";
import { CHAIN_NAME, compare, readHeads, type Head } from "../storage/chain.js";
import { readRecords } from "../storage/logFile.js";
import { LOG_NAME } from "../storage/recovery.js";
import { joinPath } from "../storage/fs.js";
import { fail, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["expect"]);
const given = args.positional[0];
if (given === undefined || args.positional.length > 1) fail("usage: chain <dir or log> [--expect <seq>:<sha256>]");
const expected = /^(\d{1,15}):([0-9a-f]{64})$/.exec(args.flags.get("expect") ?? "");
if (args.flags.has("expect") && expected === null) fail("--expect takes the number of an event and the SHA-256 of the log up to it, for example 5700:9f2c...");

const isDir = statSync(given, { throwIfNoEntry: false })?.isDirectory() === true;
const [log, dir] = isDir ? [joinPath(given, LOG_NAME), given] : [given, dirname(given)]; // `dirname` knows both kinds of slashes on Windows (B51)
const found = readHeads(nodeFs, dir); // before the log, which can go on in the meantime
const upTo = (most?: number) => nodeFs.reading(log, (file) => readRecords(file, { quick: () => {}, event: () => {} }, undefined, most)) ?? fail(`there is no log at ${log}`);
const all = upTo();
let isWrong = false;
const wrong = (text: string): void => {
  isWrong = true;
  console.log(text);
};

const { hash, wrong: change, ahead } = compare(nodeFs, log, all.validLength, all.count, found?.heads ?? []);
console.log(`log:       ${all.count} events, SHA-256 ${all.count}:${hash.digest("hex")}`);
if (all.stop !== undefined) wrong(`           behind them it can't be read: ${all.stop}`);
if (found === undefined) console.log(`${CHAIN_NAME}: there is none`);
else {
  const last = found.heads.at(-1) as Head | undefined;
  if (change !== undefined) wrong(`${CHAIN_NAME}: NOT the log that was written: something between event ${change.after + 1} and event ${change.upTo} is different`);
  else if (ahead !== undefined) wrong(`${CHAIN_NAME}: the log had at least ${ahead.seq} events`);
  else if (last?.end === true && all.count > last.seq) wrong(`${CHAIN_NAME}: the market was closed after event ${last.seq}, and there is more in the log`);
  else console.log(`${CHAIN_NAME}: ${found.heads.length} head(s), and all of them are right${last === undefined ? "" : `. The last one is after event ${last.seq}${last.end === true ? ", when the market was closed" : ""}`}`);
  if (found.unreadable > 0) console.log(`           ${found.unreadable} line(s) of it can't be read`);
}
if (expected !== null) {
  const [seq, head] = [Number(expected[1]), expected[2]];
  const there = upTo(Math.max(1, seq));
  const is = seq === 0 || there.count < seq ? undefined : compare(nodeFs, log, there.validLength, there.count, []).hash.digest("hex");
  if (is === head) console.log(`expected:  right, up to event ${seq} it is the log that was expected`);
  else wrong(`expected:  WRONG, ${is === undefined ? `the log has only ${all.count} events` : `up to event ${seq} it is another log`}`);
}
process.exitCode = isWrong ? 1 : 0;
