# Testing

How each part of Sequitur is checked, and how to run the checks. For the ideas behind them, and the bugs they found, read
[How the matching engine is tested](writeup.md).

[SPEC.md](../SPEC.md) lists every rule and invariant with the test that checks it (`file` > "test name"). `test/spec.test.ts` fails if a
row points at a file or a test that does not exist, or if an invariant in `test/support/invariants.ts` is missing from SPEC.md.
`test/docs.test.ts` does the same for the links and the npm commands in these documents.

## Kinds of tests

| Kind | Where | What it can and can't show |
|---|---|---|
| Unit tests and stories | most of `test/` | one rule at a time. A story prints each command, its outputs and the book, and pins them as an inline snapshot |
| Property tests | files named `*.prop.test.ts` | a rule holds for generated input, and a failure is shrunk to a small case |
| Integration tests | `test/server`, `test/cli` | the server over real HTTP, and the programs as real processes |
| Crash and recovery tests | `test/storage`, `test/sim`, `npm run sim` | the real storage code on a simulated disk. No real computer is unplugged |
| Stress tests | `npm run stress` | full-size logs and events, kills and low memory, with real processes on a real disk |
| Multi-machine tests | `test/cluster`, `npm run cluster:sim` | the real protocol on simulated networks and disks. It also ran [once on three cloud VMs](cluster.md#on-three-separate-virtual-machines), by hand |
| A second implementation | `npm run ocaml:diff` | both engines agree on every byte of output |
| Models | `npm run tla`, `npm run machines` | every order of steps within small bounds. Not a proof for larger ones |
| Tests of the tests | `npm run test:mutation`, planted bugs | a changed line of code is noticed |

## What is tested, and how

| Area | How it is checked | SPEC rows |
|---|---|---|
| Matching rules, order types, amend, self-match prevention | Stories: each step prints the command, the outputs and the book, pinned as an inline snapshot. Every story runs on the reference book, on the real book, and on the real book with a tick ladder.<br>Run: `npx vitest run test/stories` | M, I |
| Real book = reference book | Generated command sequences (fast-check). Outputs and snapshots are compared after every command, and a failing case is shrunk to a minimal sequence.<br>Run: `npm run test:prop` | V |
| Invariants | Checked after every generated command: book not crossed, quantity conserved per order, FIFO, no empty levels, level totals, list links, the id map, each participant's list of orders, fill-or-kill is all or nothing, post-only never takes, no self-trade, amend priority, lifecycle state, bookkeeping of the level index.<br>Run: `npx vitest run test/book` | V |
| Risk gate | Examples for each limit, and a property that no accepted order breaks a limit.<br>Run: `npx vitest run test/risk` | K |
| The engine against its rules, without its own code | A third market written from the rules only (exact integers, no imports), checks from the outside, and markets that are related in a known way.<br>Run: `npx vitest run test/model` | X |
| Auction | Worked uncross examples; a brute-force reference uncross with its own tie-break code; properties (maximum volume, nobody filled beyond their limit, at most one partial fill per side, book not crossed afterwards); the seeded random close pinned against an independent random number generator.<br>Run: `npx vitest run test/auction` | A |
| Halts and mass cancels | Stories that both engines tell word for word alike; every state of a small market, with every command in it; crashes after every byte of a mass cancel, and disks that take only a part of it; real HTTP requests that overtake each other; three machines whose leader is lost at a chosen moment.<br>Run: `npx vitest run halt haltWorld marketBeforeHalts` | H |
| Log and versions | Exact round trip, append-only writes, bad lines reported with line numbers, logs in formats v1, v2 and v3 load.<br>Run: `npx vitest run test/log` | G |
| Replay and hashing | A live run, its log and a replay give the same outputs, hash and checkpoints; `step` never mutates its input; the core uses no clock, randomness or I/O.<br>Run: `npx vitest run test/replay test/engine test/purity.test.ts` | R |
| Durability and recovery | Fault injection on an in-memory file system: power cuts that keep only synced bytes, a log torn at every offset, every bit of a log flipped, bytes of snapshots flipped, failed `fsync` calls, a recovery stopped before every step; and the kernel lock with real processes.<br>Run: `npx vitest run test/storage` | D |
| The durable exchange as a whole | Seeded simulation of commands and faults, checked against an in-memory oracle. The simulator itself is tested on an exchange that is broken on purpose.<br>Run: `npx vitest run test/sim` or `npm run sim` | S |
| Three machines | Every rule by itself; seeded runs with power cuts, bad networks, and full, damaged, burnt and outdated disks; every order of steps within very small bounds; real connections.<br>Run: `npx vitest run test/cluster`, `npm run cluster:sim -- --seeds 10000`, `npm run cluster:sim -- --all`, `npm run tla` | Z |
| The first three-machine design (a model) | All situations within bounds, with all rules and without each single one. The search is compared with a slow and simple one, and the design document with the model.<br>Run: `npx vitest run test/machines` or `npm run machines` | Q |
| Market data and positions | L2 and L3 clients rebuilt from the feed equal the engine's book after every event; positions always sum to zero and match those of the risk gate.<br>Run: `npx vitest run test/marketdata test/projection` | F, P |
| Real market data adapter | Generated engine runs, written as LOBSTER files by an independent writer and read back: exact book, partial depth, a start in the middle, and one wrong number found at its row.<br>Run: `npx vitest run test/adapters` | LB |
| The whole engine, against another language | The sample log and seeded random logs (all log versions, very large numbers, damaged records), replayed by this engine and by the OCaml one with both of its books. Every output, every state hash and the final state must be the same bytes.<br>Run: `npm run ocaml:diff` | O |
| The programs themselves | `serve`, `recover` and `simulate --dir` as real processes: the lock, a damaged market, exit codes and messages.<br>Run: `npx vitest run test/cli/programs.test.ts` | N |
| Live server | Real HTTP requests; generated commands of several traders, whose clients ask at any time, get events twice and see the server lose power. Every client must end with the server's state.<br>Run: `npx vitest run test/server` | N |
| Price-level structures | The sorted array and the tick ladder give identical outputs, snapshots and hashes.<br>Run: `npx vitest run test/book/ladder.prop.test.ts` | L |
| Types | Type-level tests: misuse, such as a raw number as a `Price` or a transition out of a finished order, does not compile.<br>Run: `npm run typecheck` | - |
| The tests themselves | Mutation testing (Stryker). Every surviving mutant is explained in [mutation-notes.md](mutation-notes.md), as a gap that was closed or as an equivalent mutant. Planted bugs are in the [bug diary](../BUG_DIARY.md)<br>Run: `npm run test:mutation` | - |

## Running the tests

```bash
npm ci
npm run typecheck                                     # strict TypeScript, including the type-level tests
npm test                                              # everything in test/
npx vitest run test/book                              # one folder, or one file
npm run test:prop                                     # property tests only
PROP_RUNS=5000 npm run test:prop -- --testTimeout=0   # more generated cases
PROP_SEED=<seed> PROP_PATH=<path> npm run test:prop   # replay one exact failure (both are printed on failure)
npm run sim -- --seeds 500                            # the durable exchange under faults
npm run chain -- data/market                          # is the log of your market still the one that was written?
npm run stress -- --events 300000                     # long logs, large events, kills and low memory, with real processes
npm run ocaml:diff                                    # the same logs through the OCaml engine (needs OCaml)
npm run test:mutation                                 # slow; also a GitHub Actions workflow that is started by hand
```

In Windows PowerShell, set the variables first: `$env:PROP_RUNS=5000; npm run test:prop -- --testTimeout=0`.

No test depends on how fast the computer is: a slow or busy one may take many times as long and must come to the same result. On Windows
two tests are always skipped, because they check a per-process limit on open files and the folder of a local socket, and Windows has
neither. Three more are skipped unless your account may create symbolic links to files (Developer Mode, or an administrator). All of them
run on Linux.

## Reading a failure

When a property fails, the test prints the **shrunk** (minimal) command sequence. For example, if `cancel` in the real book stops
updating the level total, the invariant test reports:

```
Minimal command sequence:
    1. buy(#1, 95, 1)
    2. buy(#2, 95, 1)
    3. cancel(#1)
Cause: invariant broken at step 3: cancel(#1)
```

The simulator does the same for crashes: it prints the steps that are left, and the command that runs the same seed again.

## What the tests found

The [bug diary](../BUG_DIARY.md) has each real bug with the smallest example, its cause and its fix, and the bugs that were planted on
purpose to see whether the tests catch them. Some of the real ones:

- B1: the log reader crashed on a command type named like an inherited property. Found by mutation testing.
- B2: a limit order that traded on arrival rested in the wrong lifecycle state. Found by a new invariant.
- B3 to B7: durability promises that broke around a restart. Found by the simulator.
- B8 and B9: the auction with numbers near 2^53. Found by the OCaml engine.
- B10: the LOBSTER reader and times with too many digits. Found by the first real file.
- B12 and B13: a double click that gave two orders, and a page that was older than its server. Found in a browser.
- B14 to B20: a damaged log that lost its good records too, histories that got mixed, and two programs on one market.
- B21 to B25: a program that emptied the log of a market, and events and logs so large that a market could not be opened again.
- B26 to B30: a position limit that kept traders from coming back within it, and sums that were rounded near 2^53.
- B31 to B37: a stranger who could take over a name, one visitor who could take all names, and other ways to abuse a server.
- B38 to B44, B50, B54: mistakes between three machines, found by their simulator, an exhaustive search of small cases, real processes and
  mutation testing.
- B46: lots that filled while an amend was on its way were traded a second time.
- B47 to B50: a flood of orders that kept the operator from halting the market, and stolen tokens that stayed valid too long.
- B51 to B53: a command that crashed when it was given a file instead of a folder, and two security gaps on Windows. Found while bringing
  the tests to Windows.

## What is not tested

No computer has lost its power in a test, apart from one cloud machine that was switched off without a shutdown, and the programs have not
been tried on macOS. [limitations.md](limitations.md) has the complete list.
