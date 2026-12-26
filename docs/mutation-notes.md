# Mutation testing notes

How to run: `npm run test:mutation` (Stryker + Vitest runner, config in `stryker.config.json`).
Mutated: the core; the list is in `stryker.config.json`.
Not mutated: `src/reference` (it is the oracle the real book is tested against).
Each section is about the code that was new at that time, and its line numbers are the ones of that time.
No TypeScript checker: see D25. The HTML/JSON report goes to `reports/mutation/` (gitignored);
`reports/mutation-summary.md` is the short committed summary.

## First run (before any test changes): 72 mutants not killed

Each one is either a **gap** (a test was added or strengthened to kill it) or **equivalent**
(no test can tell it apart from the original, with the reason).

### src/book/orderBook.ts
| Line | Mutant | Verdict |
|---|---|---|
| 87 | `default:` branch removed | equivalent - `assertNever`, unreachable while the switch is exhaustive (the compiler proves it) |
| 75 | asks side `"Sell"` -> `""` | equivalent - `before()` only asks "is it Buy?", so `""` behaves as Sell |
| 100 | `cmd.type === "NewMarket" ? undefined : cmd.price` -> always `cmd.price` | equivalent - a NewMarket has no `price` field, so `cmd.price` is `undefined` anyway |
| 183-184 | fast `pop()` path for an emptied best level disabled (`length + 1`, condition `false`) | equivalent - the slow path (`findIndex` + `splice`) gives the same array; only cost changes (O(1) -> O(log L + L)) |
| 210 | `usedIdList()` sort removed / comparator changed | **gap** - the generators issue ids in increasing order, so the set was already sorted. Killed by "usedIds in the hash are sorted even when ids arrive out of order" |
| 243 | `internals().linked` -> `true` | equivalent for correct code - it is a test-only observer used by the invariant checker; it can only matter when the book is already broken (planted bug d covers the same structure) |
| 253 | `bestLevel` undefined check removed | equivalent - `Map.get(undefined)` is `undefined` too |
| 266 | `(lo + hi) >>> 1` -> `lo + hi >> 1` | equivalent - `+` binds tighter than `>>`, and indexes are small non-negative ints |
| 275 | `findIndex` guard removed / message | equivalent - unreachable guard (a level in the map is always in `prices`; invariant V7 checks it) |

### src/engine/engine.ts
| Line | Mutant | Verdict |
|---|---|---|
| 46 | `if (!next.ok) throw` removed | equivalent - unreachable: `event.seq` was already checked to be `lastSeq + 1` |

### src/log/eventLog.ts
| Line | Mutant | Verdict |
|---|---|---|
| 50 | `default:` branch | equivalent - `assertNever` |
| 60, 77 | file options `{ encoding, flag }` emptied | equivalent - Node's defaults for `appendFileSync`/`writeFileSync` are the same |
| 89 | `line.trim() === ""` -> `line === ""` | **gap** - no test had a whitespace-only line. Killed by the new bad-lines test |
| 111, 176 | "record is not an object" check removed / `isObject` weakened | **gap** - no test had a JSON line that is an array, number or null. Killed by the new bad-lines test |
| 117, 119, 145, 147 | `join(", ")` -> `join("")` in "unexpected/missing field(s)" | **gap** - every test had only one extra/missing field. Killed by lines with two |
| 121 | "seq must be a number" | **gap** - killed by `"seq":"1"` |
| 122 | `if (!seq.ok) return seq` removed | **gap** - no line had a negative or fractional seq. Killed by `"seq":-1` |
| 125 | `typeof ts !== "number"` -> `false` | equivalent - `Number.isSafeInteger` already rejects non-numbers |
| 133 | command "not an object" | **gap** - killed by `"command":5` |
| 142 | `typeof type !== "string"` -> `false` | **gap and a real bug** - see BUG_DIARY "Log reader crashed on command type "toString"". The `in` check also matched inherited names (`toString`, `constructor`, `__proto__`), and the reader threw instead of reporting the line. Fixed with `Object.hasOwn` |
| 150 | `if (!id.ok) return id` removed | **gap** - no line had an invalid orderId. Killed by `"orderId":0` |
| 172 | `typeof v === "number"` -> `true` | **gap** - killed by `"orderId":"1"` (message "expected a number") |

### src/marketdata/feed.ts
| Line | Mutant | Verdict |
|---|---|---|
| 55 | "a Cancel produced a Fill" guard | equivalent - unreachable by construction (a Cancel never returns a Fill; the differential test checks outputs) |
| 72 | level sort in `diffLevels` removed / comparator changed | **gap** - through the engine, changed levels on one side already come out best-first (a sweep removes from the top, a new level appears alone). Killed by a direct `FeedPublisher.publish` test with before/after books whose changed levels are out of order |

### src/marketdata/client.ts
| Line | Mutant | Verdict |
|---|---|---|
| 13, 23, 24 | `trades` list not kept | **gap** - no test read `client.trades`. Killed by "the client keeps every Trade in order" |
| 16 | "stale:" message emptied | **gap** - killed by checking the exact stale message |
| 37 | `isStale()` -> `true` | **gap** - killed by "a fresh client is not stale" |

### src/replay/replay.ts
| Line | Mutant | Verdict |
|---|---|---|
| 34-35 | checkpoint interval validation removed / weakened | **gap** - killed by "checkpoint interval must be a positive integer" |
| 38 | checkpoint taken after every event | **gap** - live and replay were mutated the same way, and `firstMismatch` ignores extra checkpoints. Killed by "checkpoints are taken exactly at multiples of N" |
| 57, 62 | `outputs` of a replay wrong or not collected | **gap** - killed by "replay outputs equal the live outputs" (property) |
| 59 | `opts.until !== undefined` -> `true` | equivalent - `seq > undefined` is `false`, so nothing changes |
| 71 | "bad log" throw removed | **gap** - killed by "replay of a bad log throws with the line numbers" |

### src/book/lifecycle.ts
| Line | Mutant | Verdict |
|---|---|---|
| 22 | `resting()` error message emptied | **gap** - killed by checking the message |

## Result after the fixes

Two re-runs after adding the tests above. Still not killed, all **equivalent** or unreachable:
orderBook 75, 87, 100 (x2), 183, 184, 243, 253, 266, 275 (x2); engine 46 (x2); eventLog 50, 60 (x3),
77, 125, 143 (`typeof type !== "string"` -> `false`: after the fix, `Object.hasOwn` already rejects
non-string types, so the extra check is redundant); feed 55 (x3); replay 59.
The second re-run also killed replay 71 (`join("\n")` of the error list; the test now has two bad lines).
Counts: `reports/mutation-summary.md`.

## FOK and post-only: `src/book/orderBook.ts`, `src/log/eventLog.ts`

Command: `npx stryker run --mutate "src/book/orderBook.ts,src/log/eventLog.ts"`.
Besides the equivalent mutants already listed above (line numbers moved), the new code left these,
all **equivalent**:

| File:line (at that time) | Mutant | Why equivalent |
|---|---|---|
| orderBook 103 | `cmd.type === "NewLimit"` -> `true` in the post-only check | only a NewLimit can carry `postOnly`; for other commands the field is `undefined` |
| orderBook 269 (x4) | `hasAtLeast` loop: `i >= 0` -> `true` or `\|\|`, `sum < qty` -> `true` or `<=` | reading past the end gives `prices[-1] === undefined`, and `crosses()` with `undefined` is `false`, so the loop still stops; counting past `qty` only costs time, the answer `sum >= qty` is the same |
| eventLog 154 | `optional[type] ?? []` -> `["Stryker was here"]` | it would only allow a field literally named "Stryker was here" |
| eventLog 179 | `type === "NewLimit"` -> `true` before reading `postOnly` | a non-limit command with `postOnly` was already rejected as an unexpected field |

## Amend and self-match prevention: `orderBook.ts`, `lifecycle.ts`, `eventLog.ts`, `feed.ts`

First run on the new code found **gaps**, all fixed:
- `lifecycle.ts` `resize()` had no direct test (its checks and the Resting/PartiallyFilled choice
  survived) - added "resize (amend, DecrementAndCancel)" tests.
- The lifecycle kind and filled count of a resting order were not observable, so `filled += fillQty`
  -> `-=` survived. `internals()` now exposes `kind` and `filled`, and a new invariant (V14) checks
  them against the ledger. **That invariant found a real bug: BUG_DIARY B2.**
- `selfMatch` `totalQty -= done.cancelled` -> `+=` was only killed in some random runs. Added a
  deterministic test that runs the invariants on fixed amend/self-match sequences.

Remaining, all **equivalent**:
| File (lines at that time) | Mutant | Why equivalent |
|---|---|---|
| orderBook 213 | `m > remaining` -> `m >= remaining` in DecrementAndCancel | `m === remaining` already returned one line above |
| orderBook 225 | `default:` of the STP switch | `assertNever`, unreachable |
| eventLog (encoder) | `if (x !== undefined) command[k] = x` -> always assign | `JSON.stringify` drops keys whose value is `undefined`, so the bytes are the same |
| eventLog (encoder) | `case "Cancel":` falls through to the Amend case | a Cancel has no `newPrice`/`newQty`, so the Amend branch writes the same object |
| eventLog (reader) | `typeof mode !== "string"` -> `false` in the stp check | `includes()` already rejects non-strings |
| feed 54-55 | `find(o => o.type === "Amended")` -> first output; Cancel branch removed | for an Amend the first output IS `Amended`; a Cancel's `side` is `undefined` anyway |
| feed 58 | "Fill without an aggressor" guard | unreachable by construction |
Plus the equivalent book mutants listed in the first section (line numbers moved).

## Risk gate: `riskGate.ts`, `engine.ts`, `eventLog.ts`

First run found **gaps**, now killed: `canonicalRisk` (the hash form: sorting and `null`s were not
tested at all), `limitsFor` key presence, the "own participant only" filter in the open-qty walk
(the gate was only ever tested with one participant per side), the sell side of the position check,
and several config-parsing messages (non-array/non-object overrides, two unexpected keys).
Added: `test/risk/riskGate.test.ts`, stories R7 and R8, more bad config lines.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| riskGate `checkOrder` | `limits.maxOrderQty !== undefined` / `maxAbsPosition !== undefined` / collar guards -> `true` | comparisons with `undefined` are `false`, so no reject happens either way (only extra work) |
| riskGate `checkOrder` | market-order price `undefined` branch removed | a NewMarket has no `price` field |
| riskGate `afterOutputs` | "unchanged -> return the same object" shortcut removed/changed | returns an equal new object; only identity differs |
| riskGate `afterOutputs` | "Fill without a taker side" / "unknown owner" guards | unreachable by construction |
| riskGate `canonicalRisk` | `?? null` -> `&& null` | JSON writes `undefined` array entries as `null` too |
| riskGate `canonicalRisk` | `<` vs `<=` in the comparators | participants are unique, so no two keys are equal |
| engine `takerSide` | Cancel/ConfigSet branch removed; `find` predicate -> first output | their `side` is `undefined` anyway; for an Amend the first output is `Amended` |
| engine step | `case "Cancel":` falls through to the order branch | the gate compares `undefined` values, so it never rejects a cancel; outputs are the same |
| eventLog `encodeConfig` | `if (x !== undefined)` -> always assign | `JSON.stringify` drops `undefined` values |
| eventLog `positive()` | `typeof v === "number"` -> `true` | `Number.isSafeInteger` rejects non-numbers |

## Projections: `positions.ts`, `l3.ts`

**Gaps** found and killed: a rejected duplicate id could overwrite who owns that id (the projection
only registers owners on `Accepted`; no test had a duplicate with another participant), the taker side
of an amend that trades, the sort of the report, and the L3 client's trade list. Added deterministic
tests for each (`test/projection/projections.test.ts`).

**Equivalent**: `a.position > 0` -> `>= 0` (the closing loop only runs with a non-zero position);
`left > 0` -> `>= 0` (a zero-qty lot changes no cost and is dropped when reached); `den === 0` branch
(the avg is `null` when flat anyway); `outputs[i] ?? []`; the L3 `side !==` check (an order never
changes side); `if (o !== undefined)` in `OrderReduced` (the publisher never reduces an unknown id);
the arrival sort in `L3Client.book()` (a `Map` keeps insertion order and a moved order is deleted
and re-inserted, so it is already in arrival order); the aggressor-side branches and unreachable
guards shared with the L2 feed.

## Durability: `fs.ts`, `snapshot.ts`, `recovery.ts`, `durableExchange.ts`, `crc32.ts`, `eventLog.ts`

First run found **gaps**, now killed: the in-memory file system's crash model had no tests of its
own (which names survive, torn tails, `fsyncDir` of one directory, `list` order, error messages,
`corrupt` bounds); no test showed that the snapshot temp file must be fsynced before the rename (a
crash right after a snapshot must keep it whole); `DurableExchange.flush()`; the `$` anchor of the
CRC suffix (text after a valid checksum was accepted by the mutant); snapshot validation messages
(wrong version, missing fields, lastSeq mismatch, a state that rebuilds to another hash); overrides
with only one limit in a snapshot round trip. Added `test/storage/memoryFs.test.ts` and more cases
in `test/storage/durability.test.ts`. The unused `dirs` set in `MemoryFileSystem` was removed.

Remaining, **equivalent** (or not observable in the in-memory model):
| Where | Mutant | Why |
|---|---|---|
| recovery | `truncatedChars > 0` -> `>= 0` / `true` | cutting a file to its own length changes nothing |
| recovery | `fs.fsync` after the truncate removed | in the model a truncate also lowers the synced length, so the cut is already durable (on a real disk the fsync is needed; kept) |
| recovery | "missing" branch, `?? ""` | `list` and `read` agree, so a listed snapshot is never missing |
| durableExchange | `fs.mkdir` removed; `fsync` of the new empty log removed | the model has implicit directories; an empty file has no content to lose |
| durableExchange | `every !== undefined` -> `true` | `seq % undefined` is `NaN`, never `0` |
| eventLog | default durability `{ kind: "none" }` -> `{}`; `sinceSync === 0` early return removed | both still mean "no fsync"; an extra fsync only costs time |
| snapshot | temp name, `.json` regex anchor, `sort()` of the list | `list` is already sorted; names never clash |
| snapshot | `"Sell"` -> `""` side when restoring asks | the book treats anything but "Buy" as the sell side |
| crc32 | `n < 256` -> `<=`; `>>> 0` -> `>> 0` | entry 256 is never read; a `Uint32Array` stores the value mod 2^32 anyway |

## Auction: `phase.ts`, `uncross.ts`, `engine.ts`, `aggressor.ts`

**Gaps** found and fixed:
- **The reference shared the tie-break function with the real uncross**, so the differential test
  could not catch a tie-break bug (e.g. `every` -> `some` for market pressure survived). The
  reference now has its own tie-break code (`pick()` in `src/reference/referenceAuction.ts`).
- The random close: the RNG and `closeAt` arithmetic were not pinned (story A5's seed gave a
  remainder of 0, so `+` -> `-` survived). Values are now pinned against an independent mulberry32,
  and story B1 uses a seed whose close falls two events later.
- The transition table, the canonical form of each phase, PreOpen/Closed restore, NoCancel's
  fallback band, amends outside the band (both ends), band boundaries, risk checks inside the
  auction (at-auction qty limit, other participants' at-auction orders), cancelling one of several
  at-auction orders.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| uncross `tieBreak` | `left.length === 1` shortcut removed | the general rules return the only element too |
| uncross `tieBreak` | equidistant -> `Math.max` | unreachable: the reference price is a candidate and wins that tie (D43) |
| uncross | `sort()` of bid/ask limits removed or reversed | the inputs are already in priority order (best price first), which is the contract |
| uncross | loop start `length + 1`; eligibility filter removed; `"Sell"` -> `""` | reads an `undefined` price (no effect); greedy allocation never reaches ineligible orders (they come after all eligible ones and the volume runs out first); anything but "Buy" is the sell side |
| phase | `>>> 0` -> `>> 0` at two places | the values stay below 2^31 at those points for every input, so the shift gives the same bits |
| phase canonical | `closeAt` for a non-RandomClose stage | it is `undefined`, which JSON writes as `null` too |
| engine | continuous Cancel branch removed | the risk gate never rejects a cancel and a cancel has no fills, so the order branch gives the same result |
| engine | RandomClose trigger guards, `phase.kind === "ClosingAuction"` before an early close, clearing `atAuction` after the uncross | `closeAt` is `undefined` outside RandomClose; `runUncross` returns at once outside the auction; the phase becomes Closed right after |
| engine/aggressor | "unreachable" guards and `find` predicates | as in the sections above |

## Tick ladder: `levelIndex.ts`, `orderBook.ts` (refactored onto `LevelIndex`)

`npx stryker run --mutate src/book/levelIndex.ts` and `--mutate src/book/orderBook.ts`.

**Gaps** found and fixed:
- `makeLevelIndex` always returning the sorted array survived: both structures give the same results,
  so the ladder tests could silently run on the sorted array. A test now checks the option picks
  `TickLadder`.
- `TickLadder.walk` going on into the band after the visitor stopped inside the overflow; band
  validation edges (non-integer / NaN, `lo = 1`, `lo = hi`); slots growing for out-of-band prices
  (JS arrays grow on write, so this was invisible). New unit tests and a `slotCount` observer.
- The FOK pre-check's `return false` for a blocking own order became weaker after the refactor (it
  now only ends the walk inside the visitor); the old stories always had the own order alone in its
  level. New story T12: own order behind another participant's order in the best level.
- **The snapshot and auction code in `orderBook.ts` had not been mutation-tested on this file before** (those runs
  mutated other files): `reserveId`, `auctionRest` duplicate ids, `auctionAmend` (queue place, level
  totals, unknown id), `auctionFill` (level total, non-resting id), `restingOrder`, and the id sorts in
  `ownerList` / `filledList`. The auction differential only compared snapshots, which do not show
  level totals, and rarely produced two orders on one level. Added example tests on all three
  books, a structure check (totals, links, id map) after every step of the differential, and a
  narrower price range.
- The "deterministic" self-match sequence filled the remaining maker completely, so its level
  disappeared and `totalQty -= done.cancelled` -> `+=` was invisible again; the maker now keeps qty.
- `SideBook.side` was no longer read after the refactor (dead field); removed.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| `SortedLevels.delete` | fast `pop()` path disabled | the slow path gives the same array; only cost changes (as D11 notes) |
| `SortedLevels.best` | `undefined` check removed | `Map.get(undefined)` is `undefined` |
| `SortedLevels` / binary search | `>>> 1` -> `>> 1` | indexes are small non-negative ints |
| `TickLadder.better` | `>` -> `>=` / `<` -> `<=` | only called with a new slot index, never equal to the best one |
| `TickLadder.delete` scan | `j >= 0` -> `j > 0`, `<` -> `<=` length | the scan always stops at an occupied slot first (the old best was the extreme one), and reading past the end is `undefined` |
| `TickLadder.aboveBand` | `>` -> `>=` / `<` -> `<=` | an overflow price is never equal to `lo`/`hi` (those are in the band) |
| `TickLadder.best` | overflow `undefined` check removed | `aboveBand(undefined)` is false |
| `TickLadder.walk` | first overflow pass returns `true` instead of `false` at a band price; band loop guard `bestIdx !== -1` -> `true`; loop bound `<=` | only extra iterations that visit nothing (the remaining overflow prices are below the band; `j = -1` fails the loop test; the slot past the end is `undefined`) |
| `orderBook` asks index side `"Sell"` -> `""` | | both structures only ask "is it Buy?" |
| `orderBook` `NewMarket` limit / `NewLimit` post-only guards | | as in the risk gate section: the other command types have no `price` / `postOnly` field |
| `orderBook` DecrementAndCancel `m > remaining` -> `>=` | | as in the amend section |
| `orderBook` FOK pre-check `return false` after `enough = true` -> `true` | | `enough` stays true; only extra walking |
| `orderBook` `internals().linked` -> `true`; `default:` of exhaustive switches | | as in the risk gate section |

## Simulation: `src/sim`, and the changed `recovery.ts`, `snapshot.ts`, `durableExchange.ts`

`npx stryker run --mutate "src/sim/**/*.ts"` and the same for the three changed files. `src/sim` is now
part of the default list in `stryker.config.json`: a check in the simulator that can never fail would
prove nothing, and a surviving mutant shows exactly that.

**Gaps** found and fixed:
- The simulator's own checks could be weakened unseen: the promise after a periodic snapshot, the exact
  `batch:N` bound (N-1 or N+1), the state comparison right after a recovery and right before a kill,
  and which record a flipped bit belongs to. `test/sim/simulator.test.ts` now breaks the exchange once
  for each of them.
- After a failed fsync the simulator sends one more command; with an invalid one it would have been
  refused for the wrong reason. A test now lets the stopped exchange really go on (B3).
- Bits 1 to 6 of a flip, a power cut that keeps the whole unsynced tail, flipping an older snapshot.
- Shrinking stopped after one pass over single steps; it must go round again when dropping a later step
  makes an earlier one unnecessary.
- The generator could have stopped producing plain limit orders, real duplicates or non-empty overrides,
  and the market could have stayed closed most of the time. The command stream is now run through a plain
  engine and measured.
- `listSnapshots` accepted a name with something in front of `snap-` (listed as equivalent in the durability section).
- Code that no test could tell apart because it was not needed was removed: a weight check in
  `Rand.weighted`, a fallback in `recordAt`.
- "`fs.fsync` after the truncate removed" was equivalent in the durability section. It no longer is: the log is now always
  fsynced, and dropping that is bug B5.

Remaining, **equivalent** or unreachable:
| Where | Mutant | Why |
|---|---|---|
| `default:` of exhaustive switches in `commands.ts`, `plan.ts`, `simulator.ts` | removed | `assertNever`, unreachable while the switch is exhaustive |
| `commands.ts` `valid()` | the check or the throw removed | the generator only makes valid numbers; the check is there for whoever changes it |
| `simulator.ts` | `events` starts with a junk element | the first restart cuts the list to 0 before it is read |
| `simulator.ts`, `durableExchange.ts` | `every !== undefined` -> `true` | `n % undefined` is `NaN`, never `0` |
| `simulator.ts` `flip` | `name === undefined` -> `false`; the file name used when there is none | that file does not exist, so its text is empty and the next check answers |
| `simulator.ts` `goodRecords` | text used when there is no log | no record starts with it, so the count is 0 as well |
| `shrink.ts` | first run length `steps.length * 2` | one more useless try, same result |
| `recovery.ts` | "missing" branch | `list` and `read` agree, so a listed snapshot is never missing |
| `snapshot.ts` | `sort()` of the list | `list` is already sorted |

## TLA+ model

No code in `src/` changed, so there was nothing for Stryker to do. The model has its own version of mutation
testing: `npm run tla` leaves out one step at a time and fails if TLC finds no counterexample for the
invariant that the step protects (docs/tla.md, "Can the model fail?"). All seven steps are caught.
(Later there were more steps, and a second model. `npm run tla` prints all of them.)

## LOBSTER adapter: `src/adapters`, and the changed `src/marketdata/l3.ts`

`npx stryker run --mutate "src/adapters/**/*.ts,src/marketdata/l3.ts"`. `src/adapters` is now in the default list.

**Gaps** found and fixed:
- A published level with the right size at the wrong price; the maker, price and aggressor of the rebuilt trades;
  what happens to the engine comparison while the recorded book is crossed (such executions are now counted
  as "not compared", from the first one after the crossing order; before, they were left out without a word).
- Many mutants survived because the code did more than it had to: the client looked up an order twice, the
  engine comparison remembered which order its own fill had changed, and the rebuild checked for a level that can't
  be there. These parts were made simpler instead of being explained here.

Remaining, **equivalent** or unreachable:
| Where | Mutant | Why |
|---|---|---|
| `lobster.ts` | default values of missing cells | the number of columns is checked, so a missing cell is never used |
| `lobsterEngine.ts` | start again from the recorded book after every order or every row | same result, more work |
| `lobsterEngine.ts` | `?.` on the first fill, `picked !== undefined` | the recorded order rests in our book too, so something always fills |
| `lobsterEngine.ts` | numbers of the incoming orders (`++` -> `--`, `+` -> `-`) | only have to differ from every other id |
| `lobsterEngine.ts`, `lobsterRebuild.ts`, `l3.ts` | guards that throw, `default:` of exhaustive switches, `"Auction"` | unreachable; they satisfy the compiler |
| `lobsterRebuild.ts` `difference` | one more round of the loop; `?.` on the size | both sides are missing there; the price differs already if one side is missing |
| `lobsterRebuild.ts` `followView` | `undefined` checks of the last level | a side with N filled levels has a last level |
| `lobsterRebuild.ts` `unknownOrder` | ask the client even if the level has no unknown order | the client has no order without an id |
| `l3.ts` publisher | `n.side !== w.side` | an order never changes its side |
| `l3.ts` client | `"Sell"` -> `""` | the level index only asks "is it Buy?" |

## OCaml engine: `ocaml/core`, `ocaml/log`

`npm run ocaml:mutants` (D55): one change of the text at a time; first the random logs with both books, then the
OCaml tests. Most changes are noticed by the random logs alone.

**Gaps** found and fixed:
- A market order in the auction whose id was already used: a wrong reject reason was not noticed. The random logs
  repeat ids only for limit orders. New story B8, in both languages.
- The reader's limits (`bandPercent` 0 and 101, the largest seed), JSON words cut short, a number at the end of the
  text, `\u` with capital hex digits: now in `ocaml/test/event_log_test.ml`.
- Participants with a `0` or with one character.
- Two pieces of code that did more than they had to (a check that the checksum is hex, a value that nobody
  read) were removed instead of being explained here.

Remaining, all **equivalent**:
| Where | Change | Why |
|---|---|---|
| `order_book.ml` | arrival numbers start at 1, or go up by 2 | only their order matters |
| `uncross.ml`, `reference_uncross.ml` | `buys @ sells` -> `sells @ buys` | the prices are sorted afterwards |
| `uncross.ml`, `reference_uncross.ml` | the largest volume starts at 1 | a volume of 0 then finds no candidate, which is the same answer: nothing trades |
| `uncross.ml`, `reference_uncross.ml` | the other one of two equally close prices | cannot happen: the reference price is a candidate and is closer than both (D43) |
| `crc32.ml` | 257 table entries | the last one is never read |
| `event_log.ml` `split_checksum` | `< 0` -> `<= 0` | a line that is only a checksum is refused either way |
| `event_log.ml` `parse_line` | another reason for a refused record | the reasons are for people |
| `json.ml` | another start size of the buffer | it grows |

### The TypeScript code that came with it

`npx stryker run --mutate "src/replay/canonical.ts,src/sim/crossCheck.ts,src/sim/logText.ts,src/sim/shrink.ts,src/auction/uncross.ts,src/auction/phase.ts"`

**Gaps** found and fixed:
- `canonicalOutput`: only the outputs that small examples need were checked in `npm test` (the comparison with OCaml
  covers all of them, but it does not run there). One test now has every output and flag.
- `tieBreak`: with buyers over at one price and sellers over at another, "every" -> "some" was only noticed if the
  random orders happened to give such a tie. It is a fixed story now (U11).
- The filter for orders that can trade at the price was equivalent before (see the auction section), because the volume ran out before
  the first order that can't. `allocate` no longer counts the volume (BUG_DIARY B8), so the filter is needed, and
  removing it is noticed.
- `logText.ts`: at first the tests only looked at whole random logs, so a kind of damage that did nothing would not
  have been noticed, and the comparison of the engines would have become weaker without a sign. Writing and
  damaging are separate functions now, and every kind of damage has a test.

Remaining, **equivalent** or unreachable:
| Where | Mutant | Why |
|---|---|---|
| `canonical.ts`, `logText.ts` | `default:` of exhaustive switches; `case` of a type that another check in the same function already covers | unreachable; they satisfy the compiler |
| `logText.ts` | default values of missing regex groups; `value !== null` | the groups always match, and a record has no `null` |
| `logText.ts` | another way to mix the seed; a cut that may keep the whole text | still a random log |
| `logText.ts` | other odd values, other factors | these lists are input, not behaviour |
| `shrink.ts` | a passing list is not returned at once; the first run is longer than the list | same result, more work |
| `brokenDisk.ts` | `super.mkdir(dir)` left out | the disk in memory has no directories to make |
| `uncross.ts`, `phase.ts` | the ones of the auction section | see there |

## Live server: `src/server`, and `durabilityFlag` in `src/cli/args.ts`

`npx stryker run --mutate "src/server/**/*.ts,src/cli/args.ts:39-49" --timeoutMS 8000`

**Gaps** found and fixed. The tests did not notice it when
- the taker of the house traded in every step or only sold, the price moved in one direction only, or the maker replaced
  all its orders in every step;
- `http.ts` took a content type that only contains `application/json`, a body that is too long, `after=1x` or a POST to `/`,
  ran a cut request whose first part looks like a complete order, let any number of clients wait, or gave another answer
  after a disk error;
- `market.ts` refused a command for another reason than the right one: the refusals were only compared by kind;
- `names.ts` used an empty key file, which a power cut could leave. The key now gets its name when it is complete, and a
  test cuts the power after every step of that;
- `lock.ts` took every error for a second server, for example a temporary directory that does not exist.

Code that did more than it had to was made shorter instead of being explained here: the house had a second way to fill the
book, looking for the last state hash was a loop, and a token was taken apart before it was compared.

One bug had no mutant, it came up when the code was read again: if somebody set the clock of the computer back, a trader who
had reached the limit on commands had to wait as long as the clock had gone back.

Remaining, **equivalent** or not reachable here:
| Where | Mutant | Why |
|---|---|---|
| `lock.ts` | everything about Windows | runs only there |
| `lock.ts` | the whole hash in the name; ask for an answer although the address is ours | another name, more work |
| `lock.ts` | `socket.destroy()` left out | the other side closes the connection, too |
| `house.ts` | `middle + step` -> `middle - step` | up and down are equally likely |
| `http.ts` | the pattern of `authorization` without `^` or `$`; another text if the header is missing | the token is compared as a whole |
| `http.ts` | compress from 1000 instead of 1001 bytes | the browser unpacks both |
| `http.ts` | keep a body that is too long in memory | it is refused anyway |
| `http.ts` | the text for a client that has gone | nobody reads it |
| `market.ts` | another text for a name that is not a text | it is not a valid name either |

### The ref of a command (D59): `market.ts`, `folder.ts`, and the changed parts of `eventLog.ts`, `recovery.ts` and `logText.ts`

`npx stryker run --mutate "src/server/market.ts,src/server/folder.ts,src/storage/recovery.ts:36-52,src/sim/logText.ts:80-125,src/log/eventLog.ts:186-275" --ignoreStatic --timeoutMS 8000`,
and `npm run ocaml:mutants` for the OCaml reader.

**Gaps** found and fixed. The tests did not notice it when
- a command without a ref got the ref "undefined" after a restart, which is a valid ref that somebody could send;
- `folder.ts` printed the copy command of the other system, or left out why the server does not start;
- the random logs had a ref in every v3 record, or no v3 record with a command that v1 does not have. Then the comparison with
  OCaml would have become weaker without a sign;
- the reader gave another reason for a v3 record without a checksum.

Remaining, **equivalent** or unreachable:
| Where | Mutant | Why |
|---|---|---|
| `market.ts` `submit` | `key === undefined`, `key !== undefined` | nothing is ever looked up under `undefined` |
| `market.ts` `isCommand` | a line that can't be read | the server wrote it itself; satisfies the compiler |
| `eventLog.ts` `parseEventLine` | `typeof ts !== "number"` | `isSafeInteger` refuses these, too; satisfies the compiler |
| `logText.ts` `writeLog` | a ref for v1 and v2 as well | these records are written without it |

In `event_log.ml` nobody notices the same three changes as before; none of them is about the ref.

### Sending a command again (D60): `sender.ts`

`npx stryker run --mutate "src/server/sender.ts" --timeoutMS 8000`. No gaps. Some mutants make a sender that never stops; they
time out.

The rest of D60 is in `web/`, which Stryker does not change. It was tried in a browser: answers that get lost, a server that
is killed between the order and its answer, a request that hangs, double clicks, and a page that is older than the server.

## Damage, kept files and the lock (D63, D64): `logEnd.ts`, `recovery.ts`, `lockFile.ts`, `lock.ts`, and what changed with them

`npx stryker run --mutate "src/storage/logEnd.ts,src/storage/recovery.ts,src/storage/lockFile.ts,src/server/lock.ts" --ignoreStatic --timeoutMS 8000`,
then the changed lines of `snapshot.ts`, `fs.ts`, `eventLog.ts`, `crc32.ts` and `durableExchange.ts`. What was written after that
(older snapshots, `outputFile`) was changed by hand in the same way. Stryker runs the tests in threads; a test that changes the
working directory can't run there and is skipped.

**Gaps** found and fixed. The tests did not notice it when
- a damaged record and then a write of which nothing got to the disk counted as one unfinished write: the record had been
  confirmed, and would have been cut off;
- zeros in a part of a sector were taken for a whole one, in the second sector of a record that begins in the middle of a sector;
- the address of the older versions was another one, so they would not have seen that the market is open;
- the copy of a cut-off end was made once more if it had a number in its name, or was trusted although it was not on the disk yet;
- the message of a refusal had lines about snapshots although there is none;
- an error of the lock did not say what caused it, or a writer that does not know the end of its log failed when it was asked
  for its checksum.

Two bugs had no mutant. They came up when the code was read again: which lock is taken first (B18), and `--out` with the name of
a log that is there (B21).

One change is only noticed if the tests do not run as root: `lockFile.ts` without `PRAGMA user_version = 1`. (Since then the test gives the rights of root away
for this one call, so it is noticed in both cases.)

Remaining, **equivalent** or not reachable here:
| Where | Mutant | Why |
|---|---|---|
| `lock.ts` | everything about Windows | runs only there |
| `lock.ts` | ask for an answer although the address is ours | we answer ourselves |
| `lock.ts` | `socket.destroy()` left out, on one side | the other side closes the connection, too |
| `recovery.ts` | the checksum after every record is kept, not only where a snapshot is | more memory, same result |
| `recovery.ts` | `rest === ""` left out, or another text | nothing at all also counts as an unfinished write |
| `recovery.ts` | another text for a snapshot or a log that is not there | it was in the list, or has no whole line; the result is the same |
| `logEnd.ts` | a part more in the list of sectors, empty or with a text | it has no zeros, so it says nothing |
| `logEnd.ts` | one half of "no first or no last record" | there are both or none; satisfies the compiler |
| `eventLog.ts` | another text for the policy `none`; `every` is looked at for every policy | whatever is not one of the other two does not fsync; `n >= undefined` is false |
| `eventLog.ts` | `flush` fsyncs although nothing is new | one more fsync, same content |
| `crc32.ts` | the way over bytes for all texts, or already from 0x7f on | slower, same checksum |
| `snapshot.ts` | `log: undefined` | JSON has no such field |
| `durableExchange.ts` | `every !== undefined` -> `true` | `n % undefined` is `NaN`, never `0` |

## Long logs and large events: D65 to D69

`npx stryker run --ignoreStatic` over the new files (`owners.ts`, `logFile.ts`, `largeSnapshot.ts`, `history.ts`, `bigMap.ts`) and
over the changed lines of `recovery.ts`, `durableExchange.ts`, `snapshot.ts` and `logEnd.ts`, with the tests that belong to them.
Not mutated again: the server and the simulator.

**Gaps** found and fixed. The tests did not notice it when
- a log that another program had written to between the first and the second pass was used without a word, or the end of a log
  that had become longer was cut;
- a snapshot of an older version was not used in the second pass;
- a snapshot was not given in pieces, or a wrong state hash in a file with the right checksum was let through;
- old records were read from the file up to its end instead of up to the end of their block;
- the parts of a `BigMap` had no limit, or every id got a new entry for its owner's name;
- a long line with one control character was read as a whole, a long line with a line end of Windows was not, or a log without a
  newline at its end had one more byte than its last piece;
- a mark that tells of more events than a snapshot was not the one in the message, or closing a market wrote the same snapshot again.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| `owners.ts` | one more step in a loop over pairs | a pair that is not there matches no place |
| `logFile.ts` | `<=` in the loops over pieces | one more piece of nothing |
| `logFile.ts` | without a look at the sizes in `sameBytes`, on one side | then the bytes or their number differ |
| `logFile.ts` | no early end in `readEvents` after a problem | satisfies the compiler, or is the other half of the same condition |
| `history.ts` | check the newest records, too, or write them again | they are right, and give the same line |
| `history.ts` | another text for a file that is not there | it is no record either |
| `largeSnapshot.ts` | one half of "it is not complete" | the checksum at the end finds it, with another text |
| `recovery.ts` | the checksum after every record is kept, not only where a snapshot is | more memory, same result |
| `recovery.ts` | more snapshots are looked at in the second pass | they do not fit, for the same reason as in the first |
| `recovery.ts` | nothing "arrives" at event 0 | a snapshot of nothing saves nothing |
| `durableExchange.ts` | without a snapshot, count from the first event in another way | all events were replayed then, so it is 0 anyway |
| `durableExchange.ts` | `every !== undefined` -> `true` | `n % undefined` is `NaN`, never `0` |

## Three machines: `src/machines`

`npx stryker run --mutate "src/machines/**/*.ts" --ignoreStatic`. It is slow, because every mutant of the model means many
searches. The tables of rules and promises are static; a test compares their texts with SPEC.md and docs/three-machines.md.
After the changes below, most of the mutants that had been left, and some new ones, were tried by hand with all tests.

**Gaps** found and fixed. The tests did not notice it when
- a machine that is locked for a newer period took a late `begin` for an older one: no small search had three periods and two
  changes at the same time;
- the machine that is locked first could never become the main, although it has more lines;
- `start()` forgot that a main writes one more first line after a restart;
- it counted as a mistake if fewer lines are confirmed than others have already seen (only without the rule `shown`).

Code that did more than it had to was made shorter: a step in which a machine writes to its disk later, a limit for orders that
come a third time, and a number of the operator that no machine could name any more.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| `common` | one more round, or up to the longer log | a line that is not there differs from every other one |
| `copyFrom` | "nothing new" without a look at the helper itself | with all rules a helper always has what it has said |
| `missing` | a line that was confirmed in the main's own period, too | the main has confirmed it itself |
| `changeMain` | the kind of a step without the rule `first` | the kinds are only looked at with all rules |
| `begin` | also if the machine is locked for an older period | the one that is told to begin was locked for this period, and never goes back |
| `begin` | keep what others have said | it was a helper before, and a helper knows nothing of others |
| `key` | more namings are compared, or the last text in the alphabet counts | any fixed choice gives one text for one situation |
| `key` | without `shown` | with all rules others have seen exactly what is confirmed |
| `key` | other characters between the parts | the parts can still be told apart |

## The position limit, the exact auction, and what they need in recovery (D70, D71)

Two runs. First only `test/model` against `orderBook.ts`, `lifecycle.ts`, `engine.ts`, `riskGate.ts`, `uncross.ts` and `phase.ts`, to see what the
plain market notices without any help from the older tests. Then the tests of the core against the lines that were left, and against all lines
of `riskGate.ts`, `uncross.ts` and the changed ones of `recovery.ts` and `snapshot.ts`.

What the plain market does not notice: the checks in `lifecycle.ts` that never fail while the book is right, `totalQty` and the
number of filled lots (no answer and no state has them; the invariants of the book do), and that a snapshot needs positions in a
fixed order. The older tests notice all of these.

**Gaps** found and fixed:
- Rule 3 of the auction with `some` in place of `every`: too few auctions in the random logs. There is a test with thousands of small
  ones now, and it checks that all four rules are needed in it.
- A position limit that is set for a single trader only (`overrides`) was not tried in a market of an older version.
- `sameState` could have forgotten the filled lots, or the first part of a very long list of ids.

**Equivalent**, the ones that are new:
| File | Mutant | Why |
|---|---|---|
| `riskGate.ts` | the first line of `wasRefusedBefore` left out or changed | it only saves time: the last line gives the same answer |
| `riskGate.ts` | `collar !== undefined`, `price !== undefined`, `maxOrderQty !== undefined` -> true | a comparison with `undefined` is false |
| `recovery.ts` | a second reading of the log more often than needed | it takes longer and comes to the same state |
| `uncross.ts` | `<` or `<=` in `least`, `greatest` and `size` | two equal numbers: either one is right |
| `uncross.ts` | the sorting of the limits left out | the engine gives them sorted; `uncross` does not take that for granted |

### Names, limits and settings (D75 to D77): `names.ts`, `limits.ts`, `strictJson.ts`, `config.ts`, `membership.ts`

These five files were tested with changes in every line. The other files of the server were tested the other way round: 33 protections were taken out, one
at a time, among them every fix from B31 to B36.

What was found and is covered now:
- the limit for all connections together could be left out: in the test one client had them all, and his own limit was reached first;
- a claim that was in the file already did not have to be written again when the name got a new owner. After a restart the old token would have been good;
- the counters did not have to forget anybody, so new clients would have shared one budget for ever;
- a place in the line for long answers could end before the answer was packed. No test failed, but a measurement did not fit. Now one does.

Remaining, **equivalent** or only about memory and speed:
| Where | Mutant | Why |
|---|---|---|
| `names.ts` | everything about `forget` | it only frees memory: a token brings its claim back in any case |
| `names.ts` | read the first line of the file as a claim, too | a key is no JSON object |
| `names.ts` | another text for a part of a token that is missing | then there are not four parts |
| `names.ts` | `keep` writes the claim every time | the market asks for it only once for each name |
| `names.ts` | a claim from an older version is not "kept" | then it is written once more |
| `limits.ts` | look for clients to forget at every request | slower |
| `limits.ts` | keep a counter at 0 | memory |
| `limits.ts` | parts of the patterns for addresses | the texts that they would let through are no addresses |
| `config.ts` | the longer explanation in a message | a text |
| `membership.ts` | send `token: undefined` | JSON leaves it out |
| `membership.ts` | ask a second time with the same token | the answer is the same |

## Fast starts, refs as numbers, and pages that begin with the state (D78 to D82)

`npx stryker run --mutate` over the new files (`quickRecord.ts`, `refTable.ts`, `startState.ts`) and over the changed lines of the book, the log, the
storage, the feed and the server, each part with the tests that belong to it. What was left was tried again with all tests of that folder.

**Gaps** found and fixed. The tests did not notice it when
- the short way through a log read a record without a time or without a type, or gave an order to somebody else whose name has the same place in the
  table of names;
- after a restart a ref of an order that was refused was not its sender's any more, the numbers of new orders did not count the ones that the short way
  leaves to the long one, a cancel of an order that never was kept the market from opening, or the table had an entry for every command without a ref;
- many events in one write were not compared with the length of the file, so that a second writer was not noticed, or the writer kept back everything that
  came after them;
- a machine took an event that was not the next one;
- the reader for a restart got records twice or not at all, or did not know who had sent an amend;
- the levels, the largest order number or the trades that a page begins with were wrong: only the web app and the benchmarks used these;
- the orders of the house made a new market take tokens of the old kind for 30 days;
- the web server forgot to say in the status what its machine does in a cluster, or to hand on the token of whoever sends a command (B41).

Remaining, **equivalent** or only about memory and speed:
| Where | Mutant | Why |
|---|---|---|
| `quickRecord.ts` | everything about the table of names, except that two names are compared in full | without it every name is a new text |
| `quickRecord.ts` | `>>` in place of `>>>`, another value for "no number" | only four bits of it are used; nobody looks at that value |
| `crc32.ts` | one byte at a time, or the way over bytes for all texts | slower, same checksum |
| `eventLog.ts` | `kind === "batch"` left out | `n >= undefined` is false |
| `logFile.ts`, `recovery.ts` | go on after enough records, or make an event for a record that nobody asks for | more work, same result |
| `recovery.ts` | the long way in place of the short one | that is what the short one is compared with |
| `recovery.ts` | tell a reader less about owners, or do not read with it again after a snapshot that did not fit | it remembers more until the end, and is told then |
| `recovery.ts` | what happens without a log file; how many events a snapshot with the right checksum has | the same as with an empty one; as many as the log up to there |
| `owners.ts` | one of the two ways to add a range, whatever its size | both give the same list |
| `riskGate.ts` | a new object although nothing has changed | an equal one |
| `feed.ts` | sort levels that are in order already; look for a price that is there twice, or for a level without lots | they stay in order; no book has these |
| `refTable.ts` | `>>` in place of `>>>` in the hashes; a part that grows one entry earlier or two later | another hash, just as good; there are free places in both cases |
| `market.ts` | write a claim that is in the file already | it is the same line |
| `market.ts` | compute a state hash after every event of many, too | nobody asks for these |
| `http.ts` | everything about answers that are kept packed | they are packed again |
| `startState.ts` | a name more than once in the list; one more round of the loop over ranges | the orders name a place in the list; the last range has no partner |

## Three machines at work: `src/cluster` (D83 to D86)

`npx stryker run --mutate "src/cluster/{journal,member,marketLedger,leaderDesk,config,link}.ts"` with the tests of `test/cluster` that do not need three machines at
once, and `runner.ts` alone with the ones that do. `simulator.ts` and `explore.ts` are tools: they were tried the other way round, with mistakes in the
protocol that they have to find.

Most rules of `member.ts` had been tried by the simulator, the search and the TLA+ model only. The runs here leave these out: they are slow, and what they
find depends on seeds and bounds. Now each rule has a test with messages that are written by hand (`test/cluster/rules.test.ts`), and
`test/cluster/silent.test.ts` has one real machine among others that are silent, broken or wrong.

**Gaps** found and fixed. Without the simulator the tests did not notice it when
- a machine voted for one that has less than itself, used an entry that does not follow the one before it, went on although the leader has something else than
  what was committed here, or did not compare its state after it had taken a log;
- a vote, or a message about who leads, was taken from a machine that spoke for another one;
- a leader forgot that its followers still ask, so that it took no orders any more some seconds after its election;
- a follower went on asking a frozen leader although there was another one, or an old leader never found out that it is old;
- an election that nobody would have voted for still began a new term;
- a claim to a name that came from another machine was free again after a restart, or somebody with tokens of the old kind would have got a new claim;
- an answer between two machines began and never ended, or senders who had their answer stayed in the list of those who wait.

Three answers had no test at all: the ones for an order that is not confirmed in time, for a machine without a leader, and for a leader that breaks off. All of
them must say that nothing is confirmed.

A look at the borders also changed one line: a machine that takes the log of a leader stops if the leader's journal begins exactly at the last entry that was
committed here, but has it from another term. Before, only a journal that begins further back counted.

Two bugs came up on the way: B43, because a test had left out one byte of the journal with a wrong reason, and B44, when connections were counted.
`onTheirWay()` in `leaderDesk.ts` was not used by anybody and was removed.

Remaining, **equivalent**, unreachable or only about time:
| Where | Mutant | Why |
|---|---|---|
| `member.ts` | guards with "impossible" in their text | unreachable; they say so if somebody changes the rest |
| `member.ts` | another text for "nothing is asked" | no question has such a number |
| `member.ts` | `kind === "event"` left out where the number is compared, too | the others have the number 0 |
| `member.ts` | what a follower says about the others, a vote that is written a second time, a look at the quarantine in a second place | it knows nothing about them; the same line; the first place has stopped it |
| `member.ts` | `inside`, `termAt`, `entryAt` | only the search uses them (`npm run cluster:sim -- --all`) |
| `journal.ts` | the end of the patterns; how close to the limit a write may be | what is read ends there; the limit has room for both |
| `journal.ts` | truncate although nothing is cut off | a file gets the length that it has |
| `link.ts` | the texts of refusals, the content type, a timer that does nothing any more | for people; nobody reads it; time |
| `link.ts` | an unknown sender, another method than POST | the handshake has refused him already; nobody sends that |
| `leaderDesk.ts` | what is forgotten when a machine does not lead any more | it is forgotten again before it takes the first command of its next term |
| `runner.ts` | what it says for the operator's log | for people |
| `runner.ts` | wait a little longer or shorter, ask once more, forget a timer that does nothing any more | time, or one more question |

## An amend names the whole order (D87)

`npx stryker run --mutate` over the changed lines of the book, the risk gate, the engine, the state hash, the log, the snapshots and the server, and over the form of the page
(`web/src/exchange/amend.ts`), each part with the tests that belong to it. The OCaml side: `npm run ocaml:mutants`, whose logs now have these amends, too.

**Gaps** found and fixed. The tests did not notice it when
- a large snapshot (D69) did not say that what the orders have filled is in the state hash. Such a snapshot does not fit its own hash, so a start left it out and replayed the whole log: the right
  state, but slowly, and without a word. Now the test of restarts asks that no snapshot is left out;
- a large snapshot had the new field also in a market without such an amend, where older versions have to find what they know;
- the text of an answer (`src/replay/canonical.ts`) did not say what was filled, or that an amend has ended the order: only `npm run ocaml:diff` compared that;
- the book was asked what an order has filled that is not there.

One condition of the form could not make a difference and was removed.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| `engine.ts` | an amend with the new field is recognized by the field alone; the answer of an amend might be missing | no other command has the field; there is always one |
| `engine.ts` | an amend without a new price is compared with the band | nothing is less or more than `undefined` |
| `engine.ts` | cancels and new limits take the longer way in `stepAndCompare` | the risk gate has never refused one of them |
| `riskGate.ts` | the largest quantity is compared although there is none; a market order is asked for its price | the same; it has none |
| `eventLog.ts`, `canonical.ts`, `largeSnapshot.ts` | write a field without a value | JSON leaves it out |
| `quickRecord.ts` | another value before the first record | every amend sets it before it is read |
| `recovery.ts` | commands without a quantity are asked for one | they have none, and that counts as 0 |
| `market.ts` | the old field in another command than an amend | it is refused anyway, with another text |

## A trading halt and mass cancels (D88)

`npx stryker run --mutate` over the changed lines of the engine, the state hash, the log, the snapshots, the server, the leader's desk and the random markets, and over `web/src/exchange/stop.ts`, each part with
the tests that belong to it. The OCaml side: `npm run ocaml:mutants`, whose logs now have halts and mass cancels, too.

**Gaps** found and fixed. The tests did not notice it when
- the text of the new answers was wrong (`src/replay/canonical.ts`): only `npm run ocaml:diff` compared it, as for D87;
- recovery had to begin once more, because the newest snapshot belonged to another log, and then did not remember what it had answered to a mass cancel;
- a record of a phase change had a field too many. That was so before D88 as well: only the comparison with OCaml read such records;
- the leader of three machines kept the operator's name for good, as if he had sent an order;
- the ref of a cancel belonged to the operator, if another program has written the record in its own way. That line is older, too;
- whoever has no place left for the state of the market did not hear why. Older as well.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| `engine.ts` | the stage of the auction is not asked before `closeAt` | only the random close has one, and nothing is as late as `undefined` |
| `eventLog.ts`, `logText.ts` | a `case` that shares its lines with the one before it | there is nothing in it to remove |
| `positions.ts` | the answer to a new order might be missing | there is always one |
| `largeSnapshot.ts`, `http.ts` | write a field without a value | JSON leaves it out |
| `http.ts` | another name for the one budget of all traders | there is only one |
| `http.ts` | the state for a new page is packed again for everybody | that only costs time |
| `recovery.ts` | the long way through the log in place of the short one | that is what the short one is compared with |
| `recovery.ts` | the third way through the log does not tell the answers | the first one has told the ones behind the snapshot already, and nobody is promised older ones |
| `market.ts` | a name that is a trader's for good is kept once more | it is there already, so nothing is written |
| `stop.ts` | two equal names in the list of traders | every name is there once |
| `haltMix.ts` | other chances, as long as every situation still comes up | `test/model/plainMarket.test.ts` asks for the situations, not for how often |

## Everybody's resting orders are a list of their own (D89)

`npx stryker run --mutate` over the changed lines of the book, the price levels and the engine, with the tests of the book, the engine, the risk gate, the stories, the auction, the restarts and the halts.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| `levelIndex.ts` | no prices at all take the same way as some of them | there is nothing to look for and nothing to take out |
| `levelIndex.ts` | that a price is missing is noticed one step later | it is the same error, and nobody uses the array after it |

## A machine that has started again asks the others what it may have forgotten (D90)

Planted by hand in `member.ts` and `runner.ts`, one at a time, with the tests of the protocol, the runner and the simulator. At first nobody noticed that a machine asked only as long as it had no leader, that the last of three did
not say with `--alone` that its disk is right, that such a machine could begin in the middle of taking events, or a number in place of a text in the question. There are tests for these now. In the TLA+ model each of the
four parts of the rule breaks something when it is left out.

Remaining:
| Where | Mutant | Why |
|---|---|---|
| `runner.ts` | the question that waits is not asked again at once when the machine is sure | it is asked again within a second; only the time is different |
| `runner.ts` | a machine in quarantine goes on asking | the answers change nothing for it |
| `runner.ts` | another number of tries before the note for the operator | only the time of the note is different |

## The log has a pseudonym in place of the name (D91)

Planted by hand in `names.ts`, `market.ts`, `http.ts`, `membership.ts` and `leaderDesk.ts`, one at a time, with the tests of the names, the market and the cluster. At first nobody noticed that two traders could get the same
pseudonym after a restart, or that a limit from an old log could bring a name back into it. There are tests for these now. Two parts that nothing could break were not needed, and are gone.

Remaining, **equivalent**:
| Where | Mutant | Why |
|---|---|---|
| `market.ts` | whether a trader's line is in the file is looked up under his pseudonym | then `keep` is asked every time, and it knows by itself that the line is there |
| `leaderDesk.ts` | the new token is made for the name that the operator has sent | it is the same trader: names and pseudonyms both lead to him |

## One command puts a trader out (D92)

Planted by hand in the engine, the state hash, the three forms of a saved state, the log reader, `market.ts`, `answers.ts`, `sender.ts` and the two programs that print the state, one at a time: every one of them was noticed. In OCaml the same
stories have the same text, and a mix of random markets with disabled traders is compared between the two engines byte for byte.

## Alive, ready, and numbers for whoever watches (D93)

Planted by hand in `metrics.ts`, `watch.ts`, `http.ts`, `market.ts`, `runner.ts`, `config.ts` and `serve.ts`, one at a time. At first nobody noticed that a refused mass cancel or the fsync of a directory was not counted, that the
lateness was not measured anew after each question, or that a leader called itself ready before it was. There are tests for these now, and every mistake is noticed.

## Whoever is gone can have his orders cancelled (D94)

Planted by hand in `absent.ts`, `names.ts`, `market.ts`, `http.ts`, `leaderDesk.ts`, `runner.ts`, `serve.ts` and `away.ts`, one at a time, with the tests of the timer, the names, the runner, the page and the real program. At first
nobody noticed that a timer that is turned on again went on from the old time, that a leader that had lost the others went on counting, that the others told the leader things in the wrong order, that a trader with only sell
orders was left out, or that the real program heard nobody. There are tests for these now, and every mistake is noticed. Three lines that nothing could break were not needed, and are gone.

## A name can have a password (D95)

Planted by hand in `passwords.ts`, `names.ts`, `market.ts`, `http.ts`, `desk.ts`, `leaderDesk.ts`, `runner.ts`, `config.ts`, `serve.ts` and `membership.ts`, one at a time, with the tests of the passwords, the names, the page's tokens, the
settings, the runner and the real program. At first nobody noticed that three of the rules for easy passwords did nothing that another one did not do in the examples, that somebody with a password could lose his place when all names
were taken, that the operator could have set a password for somebody else at another machine, that a new account did not count as a new name, or that a try was used up when the line was full. There are tests for these now, and every
mistake is noticed.

## What everybody may see (D96)

Planted by hand in `publicData.ts`, `http.ts`, `orderBook.ts`, `config.ts` and `serve.ts`, one at a time. At first nobody noticed that an answer that somebody had already got went on changing, that every event ordered a look of its own, that a
new process could have the numbers of the old one, or that a place was not given back after a wait without news. There are tests for these now, and every mistake is noticed.

## A chain over the log (D97)

Planted by hand in `chain.ts`, `recovery.ts`, `durableExchange.ts`, `eventLog.ts`, `market.ts`, `serve.ts` and the program `chain`, one at a time, with the tests of the chain, the programs, the market and the simulation. At first nobody noticed that a
new line went into one that a power cut had cut short, that the name of the new file was not on the disk yet, that a closed market with the policy `none` had a head for events that were not on the disk, or that an old "closed" could
come to the end of the file when a loss was accepted. There are tests for these now, and every mistake is noticed. One line that nothing could break was not needed, and is gone.

## Own orders in the closing auction (D43)

Planted by hand in the uncross of `engine.ts`: own orders are not paired, and what is left of an at-auction order is called a self-match. Both were noticed.
