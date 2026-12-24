# Mutation testing summary

Command: `npm run test:mutation` (Stryker 10.2.0, Vitest runner, `perTest` coverage, no TypeScript checker - D25).
It mutates the files that `stryker.config.json` lists. The full HTML report is written to `reports/mutation/`
(gitignored).

Every table is the record of one run, made when the code in it was new. Files have grown since, so a run today
gives other counts. What such a run left alive is explained in `docs/mutation-notes.md`, in the section about that
code: the remaining mutants are equivalent or unreachable guards.

## The first version of the book, the engine, the log, replay and the L2 feed

What these files got later (amend, self-match prevention, the auction, checksums, the level index) has its own
sections in the notes, but no table here.

| File | Killed | Timed out | Survived | No coverage |
|---|---|---|---|---|
| `src/book/lifecycle.ts` | 43 | 0 | 0 | 0 |
| `src/book/orderBook.ts` | 189 | 6 | 9 | 2 |
| `src/book/render.ts` | 25 | 0 | 0 | 0 |
| `src/engine/engine.ts` | 16 | 0 | 1 | 1 |
| `src/log/eventLog.ts` | 262 | 0 | 6 | 1 |
| `src/marketdata/client.ts` | 43 | 0 | 0 | 0 |
| `src/marketdata/feed.ts` | 40 | 0 | 2 | 1 |
| `src/replay/replay.ts` | 58 | 0 | 1 | 0 |
| **all** | 676 | 6 | 19 | 5 |

Timed-out mutants count as detected (the mutant made a loop never end, e.g. the matching loop).

## The simulator and the code it changed

Run per group of files with `npx stryker run --mutate "<files>"`. All mutants that are left are explained in
the simulation section of `docs/mutation-notes.md`.

| File | Killed | Timed out | Survived | No coverage |
|---|---|---|---|---|
| `src/exchange/durableExchange.ts` | 31 | 0 | 1 | 0 |
| `src/sim/commands.ts` | 132 | 0 | 1 | 3 |
| `src/sim/plan.ts` | 80 | 0 | 0 | 2 |
| `src/sim/rand.ts` | 23 | 0 | 0 | 0 |
| `src/sim/simFs.ts` | 21 | 0 | 0 | 0 |
| `src/sim/simulator.ts` | 275 | 0 | 5 | 2 |
| `src/storage/recovery.ts` | 51 | 0 | 1 | 2 |
| `src/storage/snapshot.ts` | 140 | 0 | 1 | 0 |

## The LOBSTER adapter, the comparison of the engines, and the auction

Run with `npx stryker run --mutate "<files>"`; `logText.ts` with `--ignoreStatic` (its lists of odd values are input
for the tests). What is left is explained in the sections for these files in `docs/mutation-notes.md`.

| File | Killed | Timed out | Survived | No coverage |
|---|---|---|---|---|
| `src/adapters/lobster.ts` | 183 | 0 | 5 | 3 |
| `src/adapters/lobsterEngine.ts` | 109 | 0 | 9 | 3 |
| `src/adapters/lobsterRebuild.ts` | 303 | 4 | 8 | 3 |
| `src/marketdata/l3.ts` | 166 | 0 | 2 | 2 |
| `src/auction/phase.ts` | 120 | 0 | 2 | 0 |
| `src/auction/uncross.ts` | 141 | 7 | 10 | 0 |
| `src/replay/canonical.ts` | 54 | 0 | 1 | 1 |
| `src/sim/crossCheck.ts` | 23 | 3 | 0 | 0 |
| `src/sim/logText.ts` | 252 | 0 | 6 | 4 |
| `src/sim/shrink.ts` | 40 | 13 | 2 | 0 |
| `src/sim/brokenDisk.ts` | 30 | 0 | 1 | 0 |

## The live server

Run with `npx stryker run --mutate "<files>" --timeoutMS 8000`. What is left is explained in the section about the server in
`docs/mutation-notes.md`. Many mutants of `http.ts` time out because a request then never gets its answer.

| File | Killed | Timed out | Survived | No coverage |
|---|---|---|---|---|
| `src/server/house.ts` | 58 | 1 | 1 | 0 |
| `src/server/http.ts` | 157 | 44 | 6 | 0 |
| `src/server/lock.ts` | 29 | 10 | 8 | 2 |
| `src/server/market.ts` | 246 | 17 | 1 | 0 |
| `src/server/names.ts` | 28 | 0 | 0 | 0 |
| `src/server/protocol.ts` | 6 | 0 | 0 | 0 |
| `src/server/replica.ts` | 29 | 0 | 0 | 0 |
| `durabilityFlag` in `src/cli/args.ts` | 30 | 0 | 0 | 0 |

After commands got refs (D59), only the changed files and lines, with `--ignoreStatic`:

| File | Killed | Timed out | Survived | No coverage |
|---|---|---|---|---|
| `src/server/market.ts` | 273 | 17 | 4 | 1 |
| `src/server/folder.ts` | 18 | 0 | 0 | 0 |
| `src/storage/recovery.ts` 36-52 | 16 | 0 | 0 | 0 |
| `src/log/eventLog.ts` 186-275 | 211 | 6 | 1 | 0 |
| `src/sim/logText.ts` 80-125 | 86 | 0 | 1 | 0 |
| `src/server/sender.ts` (D60) | 64 | 7 | 0 | 0 |

The model of three machines (`src/machines`, D61) was changed after its last run, so there are no numbers for it here. What the
run found is in its section of `docs/mutation-notes.md`.

## Three machines at work

`src/cluster` (D83 to D86) without `runner.ts`, `simulator.ts` and `explore.ts`; `docs/mutation-notes.md` says how these three were tried, and what is left.

| File | Killed | Timed out | Survived | No coverage |
|---|---|---|---|---|
| `src/cluster/config.ts` | 108 | 0 | 2 | 0 |
| `src/cluster/journal.ts` | 356 | 11 | 19 | 0 |
| `src/cluster/leaderDesk.ts` | 151 | 1 | 4 | 0 |
| `src/cluster/link.ts` | 90 | 8 | 19 | 0 |
| `src/cluster/marketLedger.ts` | 30 | 0 | 3 | 1 |
| `src/cluster/member.ts` | 830 | 1 | 31 | 17 |

## The OCaml engine

`npm run ocaml:mutants` (D55). A change that does not compile is not counted.

| File | Noticed by the random logs | Noticed by the OCaml tests | Noticed by nobody |
|---|---|---|---|
| `core/book_intf.ml` | 3 | 1 | 0 |
| `core/canonical.ml` | 7 | 0 | 0 |
| `core/engine.ml` | 64 | 2 | 0 |
| `core/order_book.ml` | 56 | 1 | 2 |
| `core/phase.ml` | 15 | 1 | 0 |
| `core/reference_book.ml` | 49 | 1 | 0 |
| `core/reference_uncross.ml` | 23 | 5 | 3 |
| `core/risk.ml` | 24 | 1 | 0 |
| `core/types.ml` | 33 | 15 | 0 |
| `core/uncross.ml` | 26 | 7 | 3 |
| `log/crc32.ml` | 14 | 0 | 1 |
| `log/event_log.ml` | 57 | 21 | 3 |
| `log/json.ml` | 85 | 19 | 1 |
