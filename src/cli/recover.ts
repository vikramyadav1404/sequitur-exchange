// Usage: node dist/cli/recover.js <dir> [--accept-loss]
// Crash recovery for a durable exchange directory (<dir>/log.ndjson + snap-*.json), see D41, D63 and the README section
// "How recovery works". Cuts off a last write that was not finished, picks the newest valid snapshot, replays the log after
// it, and prints what it did plus the recovered state hash.
// If the log is damaged, it only says so and changes nothing. With --accept-loss it then goes on without everything after the
// damage: it cuts the log there and renames later snapshots to *.stale. What it cuts off is always kept, in log.cut-<seq>.
// It also changes nothing if somebody has changed the log and `log.chain` shows it (D97), if a newer version has written the log (D59), or if another program has the market open (D64).

import { renderBook } from "../book/render.js";
import { isHalted } from "../engine/engine.js";
import { stateHash } from "../replay/replay.js";
import { nodeFs } from "../storage/nodeFs.js";
import { recover } from "../storage/recovery.js";
import { fail, openLog, parseArgs } from "./args.js";
import { recoveryNotes, takeMarket } from "./market.js";

const args = parseArgs(process.argv.slice(2), [], ["accept-loss"]);
const dir = args.positional[0];
if (dir === undefined || args.positional.length > 1) fail("usage: recover <dir> [--accept-loss]");

// Where there is nothing, nothing can change, and nothing should be made either.
if (nodeFs.list(dir).length > 0) await takeMarket(dir, "Recovery may change its files, so stop that one first.");
const r = openLog(() => recover(nodeFs, dir, { acceptLoss: args.switches.has("accept-loss") }));
console.log(`log:       ${r.state.lastSeq} valid record(s)${r.truncatedChars > 0 ? `, cut ${r.truncatedChars} char(s) off the end` : ""}`);
if (r.logProblem !== undefined) console.log(`           stopped at: ${r.logProblem}`);
if (r.keptIn !== undefined) console.log(`           kept in: ${r.keptIn}`);
for (const s of r.skippedSnapshots) console.log(`skipped:   ${s}`);
for (const note of r.decidedAnew.count === 0 ? [] : recoveryNotes(r).slice(0, 1)) console.log(`note:      ${note}`);
console.log(`start:     ${r.from === "empty" ? "empty state" : r.from}`);
console.log(`replayed:  ${r.replayed} event(s)`);
console.log(renderBook(r.state.book.snapshot()));
console.log(`lastSeq:   ${r.state.lastSeq}`);
console.log(`stateHash: ${stateHash(r.state)}`);
if (r.chain !== undefined) console.log(`chain:     the log is as it was written; SHA-256 ${r.state.lastSeq}:${r.chain.head().head}`);
if (isHalted(r.state)) console.log(`halted:    since event ${r.state.haltedAt}`);
for (const [who, since] of r.state.disabled) console.log(`disabled:  ${who}, since event ${since}`);
