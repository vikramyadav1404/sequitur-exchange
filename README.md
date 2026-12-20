# Sequitur

A deterministic, replayable limit order book and matching engine in TypeScript.

[![CI](https://github.com/vikramyadav1404/sequitur-exchange/actions/workflows/ci.yml/badge.svg)](https://github.com/vikramyadav1404/sequitur-exchange/actions/workflows/ci.yml)

**Live:** [vikramyadav1404.github.io/sequitur-exchange](https://vikramyadav1404.github.io/sequitur-exchange/).
Runs entirely in the browser: there is no server, so each tab has its own exchange. Sign-in takes a name only.

![Web app: sign in, place a buy limit order that fills against two resting asks, then replay the sample log and see verify fail after one event is changed](docs/media/demo.gif)

A small, deterministic exchange in TypeScript: a limit order book with a matching engine, a
sequencer and append-only event log, deterministic replay with state hashing, and a public
market-data feed.

The goal is **correctness, not speed**. The interesting parts are how it is checked:
illegal values are blocked by types, the real order book is tested against a deliberately naive
reference book on generated command sequences, invariants are checked after every command, and
replaying the same log always reproduces the same state hash.

> *Sequitur* is Latin for "it follows": the same input log always gives the same final state.

## Problem

An exchange must answer one question again and again: given everything that has happened, what
is the book now, and what trades does this new order cause? Getting it wrong is costly, and bugs
hide in edge cases (partial fills, same-price queues, cancels of half-filled orders). So the
design aims for answers that can be **checked** and **reproduced** exactly.

## Design

```
 commands ──► Sequencer ──► Event log (NDJSON, append-only)
             (seq + ts,          │
              injected clock)    │                 replay(log) ──► same state, same hash
                  │              ▼
                  └──────► Engine.step(state, event) ──► outputs ──► Feed publisher ──► Trade / L2Update
                            (pure: no clock,             │                                   │
                             no randomness, no I/O)      ▼                                   ▼
                                                     Order book                      Market-data client
                                               (same Book interface as              (rebuilds L2 from feed
                                                the naive reference book)            only, detects gaps)
```

- **Domain types** (`src/domain`): integer ticks and lots only; branded `Price`, `Qty`,
  `OrderId`, `SeqNo`; commands and outputs are discriminated unions with exhaustive switches.
- **Reference book** (`src/reference`): one array, re-sorted on every match. Slow on purpose,
  obviously correct, never optimised.
- **Order book** (`src/book`): sorted price levels, FIFO linked list per level, `orderId -> node`
  map so cancel never scans. Commands: limit, market, IOC, cancel.
- **Engine** (`src/engine`): `step(state, event) -> { state, outputs }`, rejects out-of-order events.
- **Sequencer + log** (`src/sequencer`, `src/log`): assigns gap-free sequence numbers, writes one
  JSON line per event; the reader validates every line back into typed commands.
- **Replay** (`src/replay`): rebuilds state from the log, SHA-256 of a canonical state, checkpoints.
- **Market data** (`src/marketdata`): trades and L2 level updates with their own gap-free sequence.

Details and complexity: [docs/design.md](docs/design.md). Every design choice and its reason:
[DECISIONS.md](DECISIONS.md).

## Architecture

```mermaid
flowchart TD
  CMD["Command"] -->|"LiveExchange.submit"| SEQ["Sequencer.sequence<br/>seq = lastSeq + 1<br/>ts = Clock.now()"]
  SEQ -->|"LogWriter.append"| LOG[("event log<br/>NDJSON, append-only")]
  SEQ -->|"SequencedEvent"| STEP["stepInPlace<br/>throws SequenceError<br/>unless seq = lastSeq + 1"]
  STEP -->|"apply(command)"| BOOK["OrderBook"]
  BOOK -->|"Output[]"| PUB["FeedPublisher.publish<br/>aggregateL2 before vs after"]
  PUB -->|"Trade / L2Update"| MDC["MarketDataClient.apply<br/>detects feed gaps"]
  LOG -->|"readLog / parseLog"| REP["replayEvents"]
  REP -->|"each event"| STEP
  REP --> TRK["CheckpointTracker.observe<br/>stateHash at each<br/>checkpoint interval"]
  TRK -->|"Checkpoint[]"| FM["firstMismatch<br/>against saved checkpoints"]

  classDef input fill:#DBEAFE,stroke:#2563EB,stroke-width:2px,color:#0B1F44
  classDef log fill:#EDE9FE,stroke:#7C3AED,stroke-width:2px,color:#24124D
  classDef core fill:#FFEDD5,stroke:#EA580C,stroke-width:2px,color:#431407
  classDef feed fill:#DCFCE7,stroke:#16A34A,stroke-width:2px,color:#052E16
  classDef replay fill:#FEF9C3,stroke:#CA8A04,stroke-width:2px,color:#422006
  class CMD,SEQ input
  class LOG log
  class STEP,BOOK core
  class PUB,MDC feed
  class REP,TRK,FM replay
  linkStyle default stroke:#64748B,stroke-width:1.5px
```

Colours: blue input, violet log, orange matching core, green market data, yellow replay, pink web app, grey CLIs.

The sequencer writes each event to the log before the engine sees it, so the log alone is enough to
rebuild state. Replay feeds the logged events through the same `stepInPlace` as the live run and
hashes the state at fixed intervals; `firstMismatch` names the first checkpoint that differs.

```mermaid
flowchart LR
  subgraph entry["Entry points"]
    SIM["cli/simulate.ts"]
    RPL["cli/replay.ts"]
    FEED["cli/feed.ts"]
    WEB["web/src/exchange/session.ts"]
  end
  subgraph core["src/ (shared core)"]
    LX["LiveExchange"]
    RE["replayEvents"]
    ST["stepInPlace"]
    FP["FeedPublisher"]
    MDC2["MarketDataClient"]
    SH["stateHash"]
    FM2["firstMismatch"]
  end
  SIM -->|"FakeClock + FileLogWriter"| LX
  SIM --> SH
  RPL -->|"replay()"| RE
  RPL --> SH
  RPL --> FM2
  FEED --> ST
  FEED --> FP
  WEB -->|"systemClock + MemoryLogWriter"| LX
  WEB --> FP
  WEB --> MDC2
  WEB --> RE
  WEB --> SH
  WEB --> FM2
  SH -->|"createHash, node:crypto"| NC["Node: node:crypto"]
  SH -->|"same import, aliased in web/vite.config.ts"| SHIM["Browser: web/src/shims/crypto.ts<br/>SHA-256 from @noble/hashes"]

  classDef input fill:#DBEAFE,stroke:#2563EB,stroke-width:2px,color:#0B1F44
  classDef core fill:#FFEDD5,stroke:#EA580C,stroke-width:2px,color:#431407
  classDef feed fill:#DCFCE7,stroke:#16A34A,stroke-width:2px,color:#052E16
  classDef replay fill:#FEF9C3,stroke:#CA8A04,stroke-width:2px,color:#422006
  classDef web fill:#FCE7F3,stroke:#DB2777,stroke-width:2px,color:#500724
  classDef cli fill:#E2E8F0,stroke:#475569,stroke-width:2px,color:#0F172A
  class LX input
  class ST core
  class FP,MDC2 feed
  class RE,SH,FM2 replay
  class WEB,SHIM web
  class SIM,RPL,FEED,NC cli
  style entry fill:#F8FAFC,stroke:#CBD5E1,color:#0F172A
  style core fill:#F8FAFC,stroke:#CBD5E1,color:#0F172A
  linkStyle default stroke:#64748B,stroke-width:1.5px
```

The CLIs and the web app call the same code in `src/`; the web app does not reimplement the engine.
In the browser, `web/vite.config.ts` points `node:crypto` at a SHA-256 shim that hashes the same
bytes, so state hashes match the CLI. `node:fs` points at stubs that throw, since only the log-file
helpers use it and the web app never calls them.

### One event, end to end

```mermaid
sequenceDiagram
  box rgba(219,39,119,0.15) Web
    participant S as LiveSession.submit (web)
  end
  box rgba(37,99,235,0.15) Input
    participant X as LiveExchange
    participant Q as Sequencer
  end
  box rgba(124,58,237,0.15) Log
    participant L as LogWriter
  end
  box rgba(234,88,12,0.15) Engine
    participant E as stepInPlace
    participant B as OrderBook
  end
  box rgba(22,163,74,0.15) Market data
    participant P as FeedPublisher
    participant C as MarketDataClient
  end
  S->>X: submit(NewLimit)
  X->>Q: sequence(command)
  Q->>L: append(event), one NDJSON line
  Q-->>X: SequencedEvent (seq, ts)
  X->>E: stepInPlace(state, event)
  E->>B: apply(NewLimit)
  Note over B: while the best opposite level crosses:<br/>one Fill per maker, at the maker's price
  Note over B: any quantity left rests at the limit price,<br/>at the tail of that level's FIFO queue
  B-->>E: [Accepted, Fill, ...]
  E-->>X: outputs
  X-->>S: event + outputs
  S->>P: publish(event, outputs, L2 before, L2 after)
  P-->>S: a Trade per Fill, then an L2Update per changed level
  S->>C: apply(message), rejects a gap in the feed seq
```

One `NewLimit` order in the web app, which is the one caller that runs all of these steps in a
single call. The CLIs run the same steps in parts: `simulate` uses `LiveExchange`, and `feed` runs
`stepInPlace` and `FeedPublisher` over a saved log.

## How recovery works

The durable exchange (`DurableExchange`, `npm run simulate -- --dir <dir>`) keeps two kinds of files
in one directory: `log.ndjson` (the event log) and `snap-<seq>.json` (snapshots).

1. **Log first, then apply.** Every command is appended to the log before the engine applies it.
   Each record carries a CRC-32 of its own text (log format v3). The durability policy decides when
   the log is fsync'ed: `per-event` (before the event is applied), `batch:N` (every N events), or
   `none`. A failed fsync stops the exchange; it is never retried.
2. **Snapshots.** Every N events the state is written as a snapshot: temp file -> fsync -> rename ->
   fsync the directory. A snapshot holds the canonical state, its SHA-256 hash and the sequence
   number it belongs to. The log is flushed before a snapshot, so a snapshot is never ahead of the log.
3. **Recovery** (`npm run recover -- <dir>`, also run by `DurableExchange.open`):
   - scan the log and keep its longest valid prefix - stop at the first record that is torn (no
     newline), fails its checksum, does not parse, or is out of sequence - and cut the file there;
   - take the newest snapshot that decodes, whose hash matches its state, and whose sequence number
     is not beyond that log prefix (older snapshots are tried if the newest is bad);
   - replay the log records after the snapshot.

   The result is always the exact state after some prefix of the log, with the matching hash.
   Recovery never throws on bad data and never invents events. Fault-injection tests check this by
   cutting the log at every offset, flipping characters in the log and in snapshots, and simulating
   power cuts on an in-memory file system that keeps only fsynced data.

## Invariants

Checked after every command on generated sequences:

- The book is never crossed (best bid < best ask).
- Per order: submitted qty = filled + resting + cancelled.
- FIFO: inside a price level, orders stay in arrival order.
- No empty price levels; level totals equal the sum of their orders; linked-list links agree both ways.
- Every id in the id map points to a live resting order, and every resting order is in the map.
- Market and IOC orders never appear in the book.
- The real book's outputs and snapshot equal the reference book's after every command.
- The market-data client's L2 book equals the engine's book aggregated to L2 after every event.
- Replaying a log repeatedly gives the live run's final hash and every checkpoint, every time.

## Testing

What the tests cover:

- **Matching rules** (run against both the real and the reference book): no-cross resting,
  full and partial fills on either side, sweeping several levels best price first, stopping at
  the taker's limit, FIFO at the same price, a partially filled maker keeping its queue place,
  trades at the maker's price, cancels (including after a partial fill), and rejection of
  unknown, already-finished and duplicate order ids.
- **Market and IOC orders**: sweeping the book, cancelling the unfilled rest instead of resting
  it, and burning their ids.
- **Differential and invariant checks**: on generated command sequences, the real book matches
  the reference book's outputs and snapshot after every command, and every invariant above holds.
- **Engine**: rejects sequence gaps and duplicates; `step` never mutates its input and is
  deterministic; `stepInPlace` gives exactly the same results as `step`.
- **Sequencer and event log**: gap-free sequence numbers and injected-clock timestamps, an exact
  round trip through the NDJSON file, append-only writes, and bad lines reported with line numbers.
- **Replay determinism**: replaying a log reproduces the live final hash and every checkpoint;
  `--until k` equals the live state right after event k; the state hash is stable and changes when
  anything in the state changes.
- **Checkpoint verification**: a wrong checkpoint is reported, naming the first mismatch.
- **Market data**: the client rebuilds L2 from the feed alone and always equals the engine's book;
  every trade matches a fill; feed sequence numbers have no gaps; dropped or duplicated messages
  are detected as gaps.
- **Domain types**: validating constructors reject bad values without throwing; type-level tests
  check that misuse (e.g. a raw number as a `Price`) does not compile.
- **Purity**: the core modules use no clock, randomness or I/O.
- **Rendering**: the ASCII book layout is pinned by an inline snapshot.

```bash
npm install
npm run typecheck        # strict TypeScript, incl. type-level tests (test/domain/types.typetest.ts)
npm test                 # unit, scenario, snapshot and property tests
npm run test:prop        # property tests only
PROP_RUNS=5000 npm run test:prop -- --testTimeout=0   # more generated cases
PROP_SEED=<seed> PROP_PATH=<path> npm run test:prop   # replay one exact failure (printed on failure)
```

On Windows PowerShell, set the variables first: `$env:PROP_RUNS=5000; npm run test:prop -- --testTimeout=0`.

Try the exchange on the sample log:

```bash
npm run replay -- examples/sample.ndjson                       # final book + state hash
npm run replay -- examples/sample.ndjson --until 10            # book right after event 10
npm run replay -- examples/sample.ndjson --every 25 --verify examples/sample.checkpoints.ndjson
npm run feed -- examples/sample.ndjson                         # public market-data feed
npm run simulate -- --out my.ndjson --n 500 --seed 7           # new reproducible workload
```

When a property fails, the test prints the **shrunk** (minimal) command sequence. For example, if `cancel`
in the real book stops updating the level total, the invariant test reports:

```
Minimal command sequence:
    1. buy(#1, 95, 1)
    2. buy(#2, 95, 1)
    3. cancel(#1)
Cause: invariant broken at step 3: cancel(#1)
```

## How to measure

`npm run bench` measures the matching core (`OrderBook.apply`) one command at a time:

```bash
npm run bench                                   # defaults: 200000 commands, depth 50, 5 runs, sorted array
npm run bench -- --levels both                  # sorted array and tick ladder, same workload
npm run bench -- --n 500000 --depth 200 --cancel-ratio 0.5 --cross-ratio 0.2 --seed 3 --runs 10 --warmup 3
```

How it works (`src/bench/workload.ts`, `src/cli/bench.ts`):

- A seeded generator (mulberry32) builds the workload: a prefill that puts orders on every level of
  both sides (`--depth` levels per side), then a measured stream of new limit orders and cancels.
  `--cancel-ratio` is the share of cancels; `--cross-ratio` is the share of new orders priced to
  trade on arrival. Same flags, same commands.
- Every run starts from a fresh book with the same prefill. `--warmup` runs are not recorded, so
  the JIT has compiled the hot paths before measuring.
- Each command is timed with `process.hrtime.bigint()` and recorded in an HDR histogram
  (`hdr-histogram-js`, 3 significant digits). The CLI prints p50, p99 and max per run and over all
  runs, plus the CPU model, core count, OS and Node version.
- Only the book is timed: no sequencer, log, feed or risk gate.

The numbers depend on the machine, the Node version and whatever else is running, so this README
lists none: run it and compare results from the same machine only. Timer overhead is part of
every sample, and the max is usually a garbage-collection pause.

## Web app

`web/` is a browser front end (Vite + React) for the same engine. It imports the code in `src/`
directly. The live site is built and deployed by `.github/workflows/pages.yml` on every push to
`master`.

- **Sign in**: you type a trader name; there is no password and no server. The name is
  kept in `sessionStorage` and only tags the orders you place, so the UI can show which are yours.
- **Trade**: the exchange starts from `examples/sample.ndjson`; each limit, market or IOC order you
  place, and each cancel of your own resting order, becomes a new event. The order book is rebuilt
  from the public feed by `MarketDataClient`; the queue at a price is the engine's own snapshot.
- **Replay & verify**: step through the sample log, see the book and state hash at any seq, and
  verify every checkpoint against `examples/sample.checkpoints.ndjson`. A checkbox changes one event
  by one lot, and verify then fails at the first checkpoint after it. You can also load your own log
  and checkpoint files.

Run it locally:

```bash
cd web
npm install
npm run dev
```

## Bug diary

Where real bugs found by the tests are recorded, with counterexample, root cause and fix (none so
far): [BUG_DIARY.md](BUG_DIARY.md).

## Tradeoffs and rejected alternatives

Notation: L = price levels on one side of the book, R = resting orders, F = fills produced by one
incoming order, U = order ids accepted so far.

- **Sorted array of price levels vs balanced tree**: chose a sorted array (best price last) for
  simplicity. Matching costs O(1) per fill: the best level is the last array element and the oldest
  order is the head of that level's FIFO list, so one incoming order costs O(F). Looking up a level
  by price and cancelling by id are O(1) on average (hash `Map`s). Adding a new level
  binary-searches its slot in O(log L) but then shifts array entries: O(log L) when the new level
  becomes the best, O(L) in the worst case. Removing an emptied best level is O(1); removing any
  other emptied level is O(L) in the worst case. A balanced tree would make adding and removing
  levels O(log L), at the cost of more code. (D11)
- **Tick ladder as a second level structure**: `new OrderBook({ kind: "ladder", lo, hi })` keeps
  levels in an array indexed by price over the band [lo, hi] and tracks the best occupied slot.
  Finding, adding and removing a level is O(1); when the best level empties, the next one is found
  by scanning towards worse prices, which costs the gap to it. Prices outside the band go to a
  sorted-array overflow, so every price still works. The cost is memory for the whole band and a
  band chosen up front. The sorted array stays the default; both sit behind one `LevelIndex`
  interface and a differential test keeps their outputs and hashes identical. (D45)
- **Result values vs exceptions**: bad input becomes a `Rejected` output or a `Result` error;
  exceptions are only for broken system assumptions (sequence gaps). (D2, D13)
- **Pure `step` vs in-place**: `step` copies the book so it never mutates its input;
  `stepInPlace` skips the copy for the live path and replay. A property test keeps them identical. (D12)
- **Feed L2 by diffing**: compute L2 changes by comparing the aggregated book before and after each
  event, instead of deriving them from outputs. Simpler to trust, but each event snapshots the whole
  book twice and sorts the level prices: O(R + L log L) per event. (D16)
- **Trade price**: always the resting (maker) order's price. (D7)
- **Order ids are never reused**, even after fill or cancel. (D8)

## Known limitations

- Single process, single symbol. No networking, no auth, no risk checks.
- The log is not fsync'd; a crash could lose the last lines.
- With the default sorted array, adding or removing a non-best price level is O(L) in the worst case
  (array insert/remove shifts entries). The tick ladder avoids that inside its band.
- The state hash sorts every order id ever accepted: O(R + U log U). U only grows, so checkpoints
  get slower as the log gets longer.
- The pure `step` copies the whole book per event; the live path uses `stepInPlace` instead.
- Used order ids are kept forever (to reject reuse), so that set only grows.
- No performance numbers are published; `npm run bench` measures on your machine (see How to measure).

## Layout

```
src/domain/       types, Book interface
src/reference/    naive reference book
src/book/         real order book, ASCII renderer
src/engine/       pure engine step
src/sequencer/    sequencer, clocks
src/log/          NDJSON event log writer/reader
src/exchange/     live run: sequencer -> log -> engine
src/replay/       replay, state hash, checkpoints
src/marketdata/   feed publisher, client
src/cli/          replay, feed, simulate
test/             unit, snapshot, property tests
examples/         sample log + checkpoints
web/              browser app (Vite + React) on top of src/
```

## License

MIT — see [LICENSE](LICENSE).
