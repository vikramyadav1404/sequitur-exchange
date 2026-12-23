// Usage: npm run lobster -- <messages.csv> <orderbook.csv> [--levels <n>] [--engine]
// Rebuilds the order book from a LOBSTER message file (real NASDAQ data, D52) and compares the best n levels
// with the orderbook file after every row (default: all levels the file has). Exit code 1 on a difference.
// --engine also asks for every execution whether our own engine would have filled the same order (D53);
// that is only reported and does not change the exit code.

import { EngineCheck } from "../adapters/lobsterEngine.js";
import { rebuild, showReport } from "../adapters/lobsterRebuild.js";
import { nodeFs } from "../storage/nodeFs.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["levels"], ["engine"]);
const [messages, orderbook] = args.positional;
if (messages === undefined || orderbook === undefined || args.positional.length > 2) fail("usage: lobster <messages.csv> <orderbook.csv> [--levels <n>] [--engine]");
const read = (path: string): string => nodeFs.read(path) ?? fail(`no such file: ${path}`);

const check = args.switches.has("engine") ? new EngineCheck() : undefined;
const report = rebuild(read(messages), read(orderbook), intFlag(args, "levels"), check);
console.log(showReport(report));
if (check !== undefined) console.log(check.show());
if (report.mismatch !== undefined || report.problems.length > 0) process.exit(1);
