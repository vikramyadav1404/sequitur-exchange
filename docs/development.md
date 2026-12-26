# Development

How to set up the project, what each command does, how to measure performance, and how the web app and CI fit in. The code is described in
[architecture.md](architecture.md), the tests in [testing.md](testing.md).

## Prerequisites

| Tool | Version | Needed for |
|---|---|---|
| [Node.js](https://nodejs.org/) with npm | 24 or newer. CI uses the version in `.nvmrc`, which is 26 | everything |
| Git | any recent version | getting the code |
| [opam](https://opam.ocaml.org/doc/Install.html) and OCaml | OCaml 5.2.1 ([setup](ocaml.md#run-it)) | only `npm run ocaml:test`, `ocaml:diff` and `ocaml:mutants` |
| Java | 11 or newer | only `npm run tla`, which downloads the pinned TLA+ tools once and checks their SHA-256 |

```bash
npm ci                 # the engine, the server and the tests
npm ci --prefix web    # the web app; needed for `npm run serve` and for `web/`
```

No environment variables are required. The engine, the server and the cluster use only Node's own modules. Everything in `package.json` is
a development dependency.

The test suite has been run on Linux and on Windows, and CI runs on Linux. macOS has not been tried. OCaml on Windows needs WSL.

## Commands

| Command | What it does |
|---|---|
| `npm run build` | compile `src/` to `dist/`. The commands below do this themselves |
| `npm run typecheck` | strict type checks, including the type-level tests |
| `npm test`, `npm run test:prop` | all tests, or only the property tests ([testing.md](testing.md)) |
| `npm run serve` | the live server ([operations.md](operations.md)) |
| `npm run replay`, `feed`, `simulate`, `recover`, `chain` | work with a log on the command line; see below |
| `npm run sim` | the crash simulator ([crash-recovery.md](crash-recovery.md#the-simulator)) |
| `npm run stress` | long logs, large events, kills and low memory, with real processes |
| `npm run cluster`, `npm run cluster:sim` | the operator's program for three machines, and their simulator ([cluster.md](cluster.md)) |
| `npm run machines` | the model of the [first three-machine design](three-machines.md) |
| `npm run lobster` | compare a rebuilt book with real market data ([market-data.md](market-data.md)) |
| `npm run ocaml:test`, `ocaml:diff`, `ocaml:mutants` | the OCaml engine ([ocaml.md](ocaml.md)) |
| `npm run tla` | the TLA+ models ([tla.md](tla.md)) |
| `npm run test:mutation` | mutation testing with Stryker; slow |
| `npm run bench`, `bench:engine`, `bench:large`, `bench:server` | [benchmarks](#benchmarks) |

The first lines of each program in `src/cli` list its options.

### Try the engine on the sample log

```bash
npm run replay -- examples/sample.ndjson                       # final book, state hash, positions
npm run replay -- examples/sample.ndjson --until 10            # the book right after event 10
npm run replay -- examples/sample.ndjson --every 25 --verify examples/sample.checkpoints.ndjson
npm run feed -- examples/sample.ndjson                         # the public L2 market-data feed
npm run feed -- examples/sample.ndjson --level 3               # the order-level (L3) feed
npm run simulate -- --out my.ndjson --n 500 --seed 7           # a new reproducible workload
npm run simulate -- --dir run1 --n 300 --snapshot-every 50     # the same on the durable exchange
npm run recover -- run1                                        # and recovery from its files
```

## Benchmarks

`npm run bench` measures the matching core (`OrderBook.apply`), one command at a time:

```bash
npm run bench                                   # defaults: 200000 commands, depth 50, 5 runs, sorted array
npm run bench -- --levels both                  # sorted array and tick ladder, same workload
npm run bench -- --n 500000 --depth 200 --cancel-ratio 0.5 --cross-ratio 0.2 --seed 3 --runs 10 --warmup 3
npm run bench:engine                            # every kind of command, records, hashes; see src/cli/benchEngine.ts
npm run bench:large                             # storage: a long log, large events, snapshots, memory; see src/cli/benchLarge.ts
npm run bench:server                            # orders and waiting clients over HTTP; see src/cli/benchServer.ts
```

To see whether a change made something slower, on the same computer with nothing else to do:

```bash
npm run bench:engine -- --save before.json      # before the change
npm run bench:engine -- --compare before.json   # after it: exits with code 1 if something is more than twice as slow
```

No test looks at a clock, because the numbers of a busy machine differ by more than most changes do. What was once too slow is covered by
tests that count the work instead: that the records behind a snapshot are not parsed, that a trade does not copy all positions, how large a
state is, how many bytes a ref needs.

How `npm run bench` works (`src/bench/workload.ts`, `src/cli/bench.ts`):

- A seeded generator (mulberry32) builds the workload: a prefill that puts orders on every level of both sides (`--depth` levels per side),
  and then a measured stream of new limit orders and cancels. `--cancel-ratio` is the share of cancels, and `--cross-ratio` the share of
  new orders priced to trade on arrival. The same flags give the same commands.
- Every run starts from a fresh book with the same prefill. The runs of `--warmup` are not recorded, so that the JIT has compiled the hot
  paths before anything is measured.
- Each command is timed with `process.hrtime.bigint()` and recorded in an HDR histogram (`hdr-histogram-js`, 3 significant digits). The
  program prints p50, p99 and maximum per run and over all runs, with the CPU model, core count, operating system and Node version.
- Only the book is timed: no sequencer, log, feed or risk gate.

The numbers depend on the machine, the Node version and whatever else is running. Run it yourself, and compare
only results from the same machine. The timer's own cost is part of every sample, and the maximum is usually a garbage-collection pause.

### One measurement

One laptop on 27 December 2026: AMD Ryzen 7 5825U, 8 GB of memory, Windows 11, Node 26.15.0. It says how this laptop behaves, not how fast
Sequitur is elsewhere.

- **The book alone** (`npm run bench`, five runs, 1,000,000 commands): p50 0.4 µs, p99 2 µs, longest 20.6 ms.
- **The server** (`npm run bench:server`), time until a cancel is confirmed:

| Requests a second | `fsync` for every order (the default) | without `fsync` |
|---|---|---|
| 100 | p50 8.6 ms, p99 19 ms | not recorded |
| 500 | p50 80 ms, p99 505 ms | p50 7.4 ms, p99 45 ms |

So at 500 requests a second the wait for the disk decides, not the matching. Without `fsync`, confirmed orders can be lost in a power cut:
that column only shows where the time goes. Each server figure is from a single run of 5 seconds, with client and server on the same laptop
and the server's request limits lifted. At 1,000 requests a second the benchmark stopped with a refused connection, so there is no figure
for that.

### What a shared `fsync` changes

With `--durability group`, orders that arrive while the disk is busy share the next `fsync` (D98). This was compared on one Linux machine with two
cores, where every `fsync` was made 3 ms longer on purpose, to imitate a slow disk. Time until a new order is confirmed:

| Requests a second | `per-event` (the default) | `group` |
|---|---|---|
| 100 | p50 4.7 ms, p99 5.6 ms | p50 4.8 ms, p99 5.8 ms |
| 500 | p50 152 ms, p99 4.8 s: it can't keep up | p50 6.2 ms, p99 9.9 ms |
| 2,000 | not reached | p50 7.0 ms, p99 16 ms |

Each figure is from one run of 5 seconds, with client and server on the same machine and the server's request limits lifted. The disk is imitated,
so only the comparison says something. On your own disk: `npm run bench:server -- --fsync group`.

## The web app

`web/` is a browser front end (Vite and React) for the same engine. It imports the code in `src/` directly. Every push to `master` builds
and deploys the live site with `.github/workflows/pages.yml`.

- **Which market.** The page looks for a server behind it. If there is one, the Trade tab shows the server's market
  ([how the server works](operations.md#how-the-server-works)). If there is none, as on the live site, the tab has an exchange of its own,
  and the rest of this list describes that.
- **Sign in.** You type a trader name. On a server you can also create an account with a password, and come back to it on any computer. The
  name is kept in `sessionStorage` and labels the orders you place, so the page can show which are yours.
- **Trade.** The exchange starts from `examples/sample.ndjson`. Every order, amend, cancel and phase change becomes a new event. The ticket
  offers limit (optionally post-only), market, IOC and FOK orders, and the self-match prevention mode. Open orders can be amended (a new
  price, a new total quantity, or both) or cancelled. The order book is rebuilt from the public feed by `MarketDataClient`, and the queue at
  a price is the engine's own snapshot.
- **Market phase.** Move the market through pre-open, continuous, the closing auction (order input, no-cancel, random close with a seed) and
  closed. During the auction the panel shows the price band, the indicative uncross price and volume from the feed, and the at-auction
  orders that are waiting.
- **Positions.** Position, average entry (an exact fraction) and realised PnL per trader, folded from the engine's events and outputs.
- **Replay & verify.** Step through the sample log, see the book and the state hash at any sequence number, and verify every checkpoint
  against `examples/sample.checkpoints.ndjson`. A checkbox changes one event by one lot, and verification then fails at the first checkpoint
  after it. You can also load your own log and checkpoint files.
- **Crash test.** Run a seed of the simulator and step through its orders, power cuts, failed `fsync` calls and flipped bits. After every step
  you see the log and the snapshots on the simulated disk, and what a restart would do with them. Undo one of the fixes in recovery (B4, B5 or
  B6), and the same simulator finds the bug again and shortens it to a few steps (D57).
- **Real data.** Rebuild the book from a pair of LOBSTER files, next to the published book, row by row. It starts with the hand-written
  example. You can choose two real files, which are read in the browser tab only.

Run it locally:

```bash
cd web
npm install
npm run dev
```

## Continuous integration

| Workflow | When | What it runs |
|---|---|---|
| `ci.yml` | every push and pull request | type checks, all tests, replay verification of the sample log, 1500 simulator runs, a stress run, the web build; and in a second job the OCaml tests and 1000 random logs through both engines |
| `pages.yml` | every push to `master` | builds the web app and deploys the live site |
| `simulation.yml`, `tla.yml`, `mutation.yml` | started by hand | a larger range of simulator seeds, the TLA+ models, mutation testing |

## Changing the documentation

`test/docs.test.ts` checks that every link in these documents leads to a file and a heading that exist, that a link which names a test names
a real one, and that every `npm run` command exists. `test/spec.test.ts` does the same for [SPEC.md](../SPEC.md). So run `npm test` after
renaming a file, a heading or a test.
