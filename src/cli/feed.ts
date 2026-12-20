// Usage: node dist/cli/feed.js <log> [--level 2|3]
// Runs the log through the engine and prints the public market-data feed, one JSON message per line.
// --level 2 (default): Trade + L2Update (price levels). --level 3: order-level messages (D36).

import { indicative, initialState, stepInPlace } from "../engine/engine.js";
import { readLog } from "../log/eventLog.js";
import { aggregateL2, FeedPublisher } from "../marketdata/feed.js";
import { L3Publisher } from "../marketdata/l3.js";
import { fail, intFlag, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), ["level"]);
const logPath = args.positional[0];
if (logPath === undefined || args.positional.length > 1) fail("usage: feed <log> [--level 2|3]");
const level = intFlag(args, "level") ?? 2;
if (level !== 2 && level !== 3) fail(`--level must be 2 or 3, got ${level}`);

const events = readLog(logPath);
if (!events.ok) fail(`bad log ${logPath}:\n${events.error.join("\n")}`);

let state = initialState();
const l2 = new FeedPublisher();
const l3 = new L3Publisher();
for (const event of events.value) {
  const before = state.book.snapshot();
  const r = stepInPlace(state, event);
  state = r.state;
  const after = state.book.snapshot();
  const msgs = level === 2 ? l2.publish(event, r.outputs, aggregateL2(before), aggregateL2(after), indicative(state)) : l3.publish(event, r.outputs, before, after);
  for (const m of msgs) console.log(JSON.stringify(m));
}
