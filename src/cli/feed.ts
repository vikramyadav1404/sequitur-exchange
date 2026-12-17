// Usage: node dist/cli/feed.js <log>
// Runs the log through the engine and prints the public market-data feed, one JSON message per line.

import { initialState, stepInPlace } from "../engine/engine.js";
import { readLog } from "../log/eventLog.js";
import { aggregateL2, FeedPublisher } from "../marketdata/feed.js";
import { fail, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), []);
const logPath = args.positional[0];
if (logPath === undefined || args.positional.length > 1) fail("usage: feed <log>");

const events = readLog(logPath);
if (!events.ok) fail(`bad log ${logPath}:\n${events.error.join("\n")}`);

let state = initialState();
const feed = new FeedPublisher();
for (const event of events.value) {
  const before = aggregateL2(state.book.snapshot());
  const r = stepInPlace(state, event);
  state = r.state;
  for (const m of feed.publish(event, r.outputs, before, aggregateL2(state.book.snapshot()))) {
    console.log(JSON.stringify(m));
  }
}
