// Usage: node dist/cli/recover.js <dir>
// Crash recovery for a durable exchange directory (<dir>/log.ndjson + snap-*.json), see D41 and the
// README section "How recovery works". Cuts a torn or corrupt log tail, renames snapshots beyond it to
// *.stale, picks the newest valid snapshot, replays the log after it, and prints what it did plus the
// recovered state hash. It changes nothing if a newer version has written the log (D59).

import { renderBook } from "../book/render.js";
import { stateHash } from "../replay/replay.js";
import { nodeFs } from "../storage/nodeFs.js";
import { recover } from "../storage/recovery.js";
import { fail, openLog, parseArgs } from "./args.js";

const args = parseArgs(process.argv.slice(2), []);
const dir = args.positional[0];
if (dir === undefined || args.positional.length > 1) fail("usage: recover <dir>");

const r = openLog(() => recover(nodeFs, dir));
console.log(`log:       ${r.events.length} valid record(s)${r.truncatedChars > 0 ? `, cut ${r.truncatedChars} char(s) off the end` : ""}`);
if (r.logProblem !== undefined) console.log(`           stopped at: ${r.logProblem}`);
for (const s of r.skippedSnapshots) console.log(`skipped:   ${s}`);
console.log(`start:     ${r.from === "empty" ? "empty state" : r.from}`);
console.log(`replayed:  ${r.replayed} event(s)`);
console.log(renderBook(r.state.book.snapshot()));
console.log(`lastSeq:   ${r.state.lastSeq}`);
console.log(`stateHash: ${stateHash(r.state)}`);
