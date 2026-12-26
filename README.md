# Sequitur

A deterministic, replayable limit order book and matching engine in TypeScript.

[![CI](https://github.com/vikramyadav1404/sequitur-exchange/actions/workflows/ci.yml/badge.svg)](https://github.com/vikramyadav1404/sequitur-exchange/actions/workflows/ci.yml)

**Live:** [vikramyadav1404.github.io/sequitur-exchange](https://vikramyadav1404.github.io/sequitur-exchange/).
That site is static, so each browser tab has its own exchange there. With [the server](#live-server) (`npm run serve`)
everybody who opens the page trades in one market.

![Web app: sign in, place a buy limit order that fills against two resting asks, then replay the sample log and see verify fail after one event is changed](docs/media/demo.gif)

A small, deterministic exchange in TypeScript: a limit order book with a matching engine, a
sequencer and checksummed append-only event log, deterministic replay with state hashing, crash
recovery from snapshots, a pre-trade risk gate, trading phases with a closing auction, positions
and PnL rebuilt from the log, and public L2 and L3 market-data feeds.

The goal is **correctness, not speed**. The interesting part is how it is checked: the real order book
is compared with a deliberately naive reference book on generated commands, and the whole engine with a
second one in OCaml; invariants hold after every command; a seeded simulator cuts the power, flips bits and
restarts; a TLA+ model covers the steps of recovery; every rule in [SPEC.md](SPEC.md) links to the test that
checks it; and mutation testing looks for tests that would miss a bug.

**Read this first: [How I tested a matching engine](docs/writeup.md)**, on the ideas behind the tests and the bugs they
found.

> *Sequitur* is Latin for "it follows": the same input log always gives the same final state.

## Problem

An exchange must answer one question again and again: given everything that has happened, what
is the book now, and what trades does this new order cause? Getting it wrong is costly, and bugs
hide in edge cases (partial fills, same-price queues, cancels of half-filled orders). So the
design aims for answers that can be **checked** and **reproduced** exactly.

## Features

Each row has one command that shows it. Tests run with `npx vitest run <file>`.

| Feature | What it does | Try it | Decision |
|---|---|---|---|
| Order types | limit, market, IOC, fill-or-kill, post-only | `npx vitest run test/stories/fokPostOnly.stories.test.ts` | D27, D28 |
| Amend | change price and/or quantity. The quantity is the whole order, with what it has filled, so lots that fill while the amend is on its way are never traded a second time. Same price and not more left keeps the queue place, anything else goes to the back | `npx vitest run test/stories/amendWhole.stories.test.ts` | D29, D87 |
| Participants and self-match prevention | every order has a participant; four STP modes (cancel resting, cancel aggressing, cancel both, decrement and cancel) | `npx vitest run test/stories/amendStp.stories.test.ts` | D19, D30, D31 |
| Pre-trade risk gate | max order qty, max absolute position (open orders counted as if filled), price collar around the last trade, per-participant overrides; set by a logged `ConfigSet` command | `npx vitest run test/risk` | D32-D34 |
| Trading phases and closing auction | pre-open, continuous, closing auction (input, no-cancel, random close), closed; one uncross price by maximum volume, minimum surplus, market pressure, reference price | `npx vitest run test/auction` | D42-D44 |
| Trading halt and mass cancel | the operator stops the market in any phase and lets it go on where it was; all orders of one trader, or of everybody, are cancelled in one event; every trader can do it for his own ([docs/halt.md](docs/halt.md)) | `npx vitest run test/stories/halt.stories.test.ts test/server/halt.test.ts` | D88 |
| Putting a trader out | one logged command of the operator cancels all open orders of a trader and refuses every new one, on every machine and in every replay, until another one lets him in again ([docs/halt.md](docs/halt.md)) | `npx vitest run test/stories/disable.stories.test.ts test/server/disable.test.ts` | D92 |
| Cancel on disconnect | a trader can ask for it that all of his orders are cancelled when nothing was heard from him for so many seconds; off by default, and also after a restart or with another leader he does not have to ask again ([docs/halt.md](docs/halt.md#if-your-connection-is-lost)) | `npx vitest run test/server/absent.test.ts` | D94 |
| Accounts | a name on the server can have a password: kept as a salted scrypt hash, limited against guessing, taken only over https or on the server's own computer; the operator can say that every new name needs one, or that only he gives out names ([docs/security.md](docs/security.md#passwords)) | `npx vitest run test/server/passwords.test.ts` | D95 |
| Public market data | prices, quantities and trades for everybody, without a name and without saying whose they are; off by default ([docs/security.md](docs/security.md#who-can-see-what)) | `npx vitest run test/server/publicData.test.ts` | D96 |
| Event log | NDJSON, one line per event, CRC-32 per record (format v3); v1 and v2 logs still load | `npm run replay -- examples/sample.ndjson` | D14, D22, D38 |
| Tamper detection | a file next to the log has its SHA-256 after every hundredth event and at every stop; a start refuses a log in which an event was changed, taken out, put in, moved or cut off, although all checksums are right. Whoever can write a new one of these files can only be found out with a line that was kept in another place ([docs/storage.md](docs/storage.md#has-somebody-changed-the-log)) | `npx vitest run test/storage/chain.test.ts` | D97 |
| Deterministic replay | the same log gives the same SHA-256 state hash and checkpoints | `npm run replay -- examples/sample.ndjson --every 25 --verify examples/sample.checkpoints.ndjson` | D12, D15 |
| Durability and crash recovery | fsync policy, atomic snapshots, recovery after a crash; a damaged log is refused instead of cut, and nothing that recovery takes off a log is destroyed | `npm run simulate -- --dir run1 --n 300 --snapshot-every 50` then `npm run recover -- run1` | D37-D41, D63 |
| Long logs and large events | a log is read piece by piece and never as a whole, and an event can have any number of outputs; what a market has to remember for ever takes a few bytes for each order | `npm run stress -- --events 300000` | D65-D69 |
| Deterministic simulation | one seed drives commands, power cuts, failed fsyncs, flipped bits and restarts against the durable exchange; a failing seed prints a short list of steps and the command to run it again | `npm run sim -- --seeds 500` | D48 |
| Model of recovery | a TLA+ model of the log, snapshots and recovery; TLC checks every order of steps and faults within bounds, and must find a counterexample in every version of the model with one step left out | `npm run tla` (needs Java) | D51 |
| Model of matching | a second TLA+ model: price-time priority, amend, self-match prevention and the position limit; within small bounds it has exactly the states and steps of the engine | `npm run tla` (needs Java), `npx vitest run test/engine/smallWorld.test.ts` | D72 |
| Model of an amend on its way | one order that its sender changes while others trade with it: requests come late, twice, or after a fill, and nobody may get more than he has asked for; within its bounds the engine has exactly the states and steps of the model | `npm run tla` (needs Java), `npx vitest run test/engine/amendWorld.test.ts` | D87 |
| Three machines | one market on three machines: an order is confirmed when it is on two disks, one machine can burn, an old leader can confirm nothing, and a machine with an old copy of its disk finds that out before it counts. An operator chooses the leader, the machines vote. Not examined by anybody else, never used for real ([docs/cluster.md](docs/cluster.md)) | `npm run cluster:sim`, `npm run cluster -- init`, `npm run serve -- --cluster` | D83 to D86, D90 |
| Model of three machines | the first design (then with an operator who locks machines; [docs/three-machines.md](docs/three-machines.md)), and a model that checks its rules: what one main machine and two helpers would have to do so that no confirmed order is lost if one of them burns. It tries every order of steps within bounds, and a promise must break for every rule that is left out | `npm run machines`, one story: `npm run machines -- --skip lock` | D61, D62 |
| A second engine in OCaml | the books, the risk gate, the phases, the auction and the log reader written again; both engines replay the same logs and must print the same bytes | `npm run ocaml:diff` (needs OCaml) | D54 |
| Positions and PnL | FIFO lots, exact average entry as a fraction, integer realised PnL, rebuilt from the log | `npm run replay -- examples/sample.ndjson` (printed at the end) | D35 |
| Market data | L2 (price levels) and L3 (every order) feeds with gap detection; indicative price during the auction | `npm run feed -- examples/sample.ndjson --level 3` | D16, D36 |
| Real market data | reads NASDAQ data in the LOBSTER format, rebuilds the book through the L3 client and compares it with the published book after every row | `npm run lobster -- examples/lobster/tiny_message_3.csv examples/lobster/tiny_orderbook_3.csv` | D52, D53, D56 |
| Two price-level structures | sorted array (default) or tick ladder behind one interface, with identical results | `npx vitest run test/book/ladder.prop.test.ts` | D45 |
| Benchmarks | the matching core alone: seeded workload, warm-up, per-command latency histogram; and storage: long logs, large events, snapshots, memory | `npm run bench`, `npm run bench:large` | D46, D66 |
| Mutation testing | Stryker mutates the core and reports tests that miss the change | `npm run test:mutation` | D25, D26 |
| Live server | one market for everybody who opens the page, on the durable exchange; every browser replays the server's log and compares state hashes; a kernel lock lets only one program have a market | `npm run serve`, then open `http://localhost:8080` in two windows | D58, D64 |
| Watching a server | is it alive, can it take orders, and numbers in the format of Prometheus: orders, trades, times of the disk and of the answers, what waits, how far the machines of a cluster are; nothing about a single trader ([docs/monitoring.md](docs/monitoring.md)) | `curl localhost:8080/readyz` | D93 |
| Web app | trade, amend, cancel, halt the market, change its phase, see positions, replay and verify, run the simulator and undo a fix, compare LOBSTER files | [live site](https://vikramyadav1404.github.io/sequitur-exchange/) or `cd web && npm install && npm run dev` | - |

## Design

```
 commands --> Sequencer --> Event log (NDJSON + CRC-32, append-only) --> snapshots (atomic)
             (seq + ts,          |                                        |
              injected clock)    |        recover(dir): longest valid log prefix + newest good snapshot
                  |              v                                        |
                  |        replay(log) --> same state, same hash <--------+
                  v
     Engine.step(state, event)  (pure: no clock, no randomness, no I/O)
       +- trading phase rules -- closing auction: rest without matching, then uncross at one price
       +- risk gate (per participant)
       +- Order book (same Book interface as the naive reference book)
                  |
                  v outputs
       +-> Feed publisher --> L2 / L3 messages --> Market-data clients (rebuild the book, detect gaps)
       +-> Positions projection (FIFO lots, PnL), rebuilt from events + outputs
```

- **Domain types** (`src/domain`): integer ticks and lots only; branded `Price`, `Qty`,
  `OrderId`, `ParticipantId`, `SeqNo`; commands and outputs are discriminated unions with
  exhaustive switches. An order's lifecycle is a type (`Resting | PartiallyFilled` live,
  `Filled | Cancelled` finished).
- **Reference book** (`src/reference`): one array, re-sorted on every match; a brute-force
  auction uncross. Slow on purpose, obviously correct, never optimised.
- **Order book** (`src/book`): price levels behind a `LevelIndex` (sorted array or tick ladder),
  FIFO linked list per level, `orderId -> node` map so cancel never scans the book, and a list of each participant's orders for
  mass cancels and the check of his position limit.
- **Engine** (`src/engine`): `step(state, event) -> { state, outputs }`; checks the sequence
  number, the trading phase and the risk gate, then calls the book or the auction.
- **Auction** (`src/auction`): phase transitions, the price band, the seeded random close, the uncross.
- **Risk** (`src/risk`): limits per participant, checked before an order reaches the book.
- **Sequencer + log** (`src/sequencer`, `src/log`): gap-free sequence numbers, one checksummed JSON
  line per event; the reader validates every line back into typed commands.
- **Storage** (`src/storage`, `src/exchange/durableExchange.ts`): a `FileSystem` interface (real
  disk or an in-memory one that can simulate power cuts), snapshots, recovery.
- **Replay** (`src/replay`): rebuilds state from the log, SHA-256 of a canonical state, checkpoints.
- **Projections and market data** (`src/projection`, `src/marketdata`): positions and PnL, L2 and
  L3 feeds, each with its own gap-free sequence.

The same engine in OCaml, from the types to the log reader: [docs/ocaml.md](docs/ocaml.md).
Details and complexity: [docs/design.md](docs/design.md). Every design choice and its reason:
[DECISIONS.md](DECISIONS.md).

## Architecture

```mermaid
flowchart TD
  CMD["Command"] -->|"LiveExchange.submit"| SEQ["Sequencer.sequence<br/>seq = lastSeq + 1<br/>ts = Clock.now()"]
  SEQ -->|"LogWriter.append"| LOG[("event log<br/>NDJSON, append-only")]
  SEQ -->|"SequencedEvent"| STEP["stepInPlace<br/>throws SequenceError<br/>unless seq = lastSeq + 1"]
  STEP -->|"phase rules"| PH["trading phase<br/>auction: rest, then uncross"]
  STEP -->|"checkOrder"| RISK["risk gate"]
  RISK -->|"apply(command)"| BOOK["OrderBook"]
  PH --> BOOK
  BOOK -->|"Output[]"| PUB["FeedPublisher.publish<br/>aggregateL2 before vs after"]
  BOOK -->|"Output[]"| POS["PositionProjection.apply"]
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
  class STEP,BOOK,PH,RISK core
  class PUB,MDC,POS feed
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
    REC["cli/recover.ts"]
    BEN["cli/bench.ts"]
    SMR["cli/sim.ts"]
    SRV["cli/serve.ts"]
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
    DX["DurableExchange<br/>recover()"]
    OB["OrderBook"]
  end
  SIM -->|"FakeClock + FileLogWriter"| LX
  SIM --> SH
  SIM -->|"--dir"| DX
  REC --> DX
  SMR -->|"seeded plan on a simulated disk"| DX
  SMR -->|"oracle"| ST
  SRV -->|"Market: names, owners, ids"| DX
  BEN -->|"apply() per command"| OB
  RPL -->|"replay()"| RE
  RPL --> SH
  RPL --> FM2
  FEED --> ST
  FEED --> FP
  WEB -->|"systemClock + FileLogWriter<br/>on MemoryFileSystem"| LX
  WEB -->|"Replica of a server's log"| ST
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
  class LX,DX input
  class ST,OB core
  class FP,MDC2 feed
  class RE,SH,FM2 replay
  class WEB,SHIM web
  class SIM,RPL,FEED,REC,BEN,SMR,SRV,NC cli
  style entry fill:#F8FAFC,stroke:#CBD5E1,color:#0F172A
  style core fill:#F8FAFC,stroke:#CBD5E1,color:#0F172A
  linkStyle default stroke:#64748B,stroke-width:1.5px
```

The CLIs and the web app call the same code in `src/`; the web app does not reimplement the engine.
In the browser, `web/vite.config.ts` points `node:crypto` at a SHA-256 shim that hashes the same
bytes, so state hashes match the CLI. `node:fs` points at stubs that throw: only
`src/storage/nodeFs.ts` imports it, and the web app keeps its log on the in-memory file system.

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
  Note over E: sequence check, trading phase rules,<br/>risk gate for the participant
  E->>B: apply(NewLimit)
  Note over B: while the best opposite level crosses:<br/>one Fill per maker, at the maker's price
  Note over B: any quantity left rests at the limit price,<br/>at the tail of that level's FIFO queue
  B-->>E: [Accepted, Fill, ...]
  E-->>X: outputs
  X-->>S: event + outputs
  S->>P: publish(event, outputs, L2 before, L2 after, indicative)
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
   `none`. A failed fsync stops the exchange; it is never retried, and the stopped exchange refuses
   everything until it is reopened.
2. **Snapshots.** Every N events the state is written as a snapshot: temp file -> fsync -> rename ->
   fsync the directory. A snapshot holds the canonical state, its SHA-256 hash and the sequence
   number it belongs to. The log is flushed before a snapshot, so a snapshot is never ahead of the log.
   The server writes one only when the log has grown by a quarter since the last one, and in between moves a mark along: an
   empty file `log.mark-<seq>` that says how long the log was.
3. **Recovery** (`npm run recover -- <dir>`, also run by `DurableExchange.open`):
   - before it, the programs take the lock of the market, so that no second one works on the same files;
   - take the newest snapshot that decodes and whose hashes match its content;
   - go through the log piece by piece, up to the first record that is torn (no newline), fails its checksum, does not parse, or is out of sequence;
   - look at what is behind the last good record. A crash can leave one write there that was not finished, and nobody was told
     that this command counts. It is copied to `log.cut-<seq>` and then cut off;
   - anything else was complete once and is damaged now, and so is a log that ends before its newest snapshot or mark. **Then recovery
     changes nothing and does not open the market.** It says where the damage is and what is still good;
   - compare the log with `log.chain`, which has its SHA-256 after some of its events. If somebody has changed an event and made its checksum right again, it is another log: refused, too (D97);
   - if the snapshot belongs to this log, the engine replays the records after it; otherwise an older one is tried, and
     without any the engine replays all of them;
   - fsync the log and the directory, so everything that was just read is really on the disk.
4. **After damage** somebody has to decide, because confirmed events are at stake: put a good copy of the log back, or go on
   without everything after the damage with `npm run recover -- <dir> --accept-loss`. What that cuts off is kept, too, and
   later snapshots are renamed to `<name>.stale`: the log goes on along another history from here, so they must not
   look usable later. [docs/storage.md](docs/storage.md) has the steps, and what all of this takes for granted about the
   operating system and the disk.

The result is always the exact state after some prefix of the log, with the matching hash. Recovery never invents events, and
never leaves one out without a word. A record that is not damaged (its checksum is right) but that this version does not know
comes from a newer one: then recovery refuses the log and changes no file, instead of cutting off good events.

A TLA+ model of these steps is in [docs/tla.md](docs/tla.md). Fault-injection tests check the code by cutting the log at every
offset, flipping every bit of a small log, stopping a recovery before each of its steps, and simulating power cuts on an
in-memory file system that keeps only fsynced data.

## How the simulator works

```bash
npm run sim -- --seeds 500
```

This runs the real durable exchange against a simulated disk, once per seed (`src/sim`). `npm run
simulate` is something else: it only writes a sample workload to a log.

1. **Plan.** A seeded generator (mulberry32) picks the durability policy, the snapshot interval and a list
   of steps: submit a command (any type, risk configs and phase changes included), take a snapshot, cut
   the power, make the n-th fsync from now fail, flip a bit in the log or in a snapshot, or kill and
   restart the process. Each seed also decides how often each fault happens. Nothing else is random, and
   the clock is the step number, so a seed always gives the same run.
2. **Oracle.** A plain in-memory engine is fed the same events. While the exchange runs, every output and
   the state must be the same in both.
3. **After every restart** the recovered state must be the oracle's state after some prefix of the events,
   and the log must hold exactly those records. That prefix must be the longest one that is still undamaged
   on the disk. No acknowledged event may be missing with `per-event`, at most the last N-1 with `batch:N`,
   and none under any policy if the process died without a power cut or if a snapshot or an earlier
   restart had already covered it. After a power cut no snapshot may be
   ahead of the log, and after a failed fsync the exchange must refuse to go on. A log with a damaged record must be refused
   without a change; the simulator then accepts the loss, as an operator would. Every other log must be opened. What a restart
   cuts off the log must be in another file that survives the next power cut.
4. **When a seed fails**, the simulator drops steps from its plan as long as it still fails, then prints the
   steps that are left with what happened at each one, and the command that runs the seed again:
   `npm run sim -- --seed <seed> --steps <steps> --trace`.

The tests also break the exchange on purpose, one promise at a time, and check that the simulator
notices. The bugs it found are B3 to B7 in [BUG_DIARY.md](BUG_DIARY.md). CI runs a fixed range of seeds on
every push; a larger range is a manual GitHub Actions workflow. (D48)

## Real market data

There is an adapter for real NASDAQ data in the [LOBSTER](https://lobsterdata.com) format: a message file (every
new order, cancel and execution) and an orderbook file (the best levels after every message).

```bash
npm run lobster -- examples/lobster/tiny_message_3.csv examples/lobster/tiny_orderbook_3.csv --engine
npm run lobster -- <messages.csv> <orderbook.csv> --levels 5
```

- Every message becomes L3 messages for the same client that reads this engine's own feed. After every row
  the client's best levels must equal the published ones; the first difference is printed with its row.
- A file starts in the middle of the day and shows only the best levels. What it cannot show has one rule each
  (orders from before the file, levels that leave and come back, hidden executions, halts), and every row
  that is not applied is counted with its reason instead of guessed at. (D53)
- `--engine` also asks for every execution whether this project's matching engine would have filled the same
  resting order. It only reports; the engine is not changed to fit.

With the free sample for Amazon of 2012-06-21 (10 levels), the rebuilt book equals the published one after every row.
What else that file showed is in D56.

The repository contains only a small hand-written example. Free samples of real data are on the
[LOBSTER website](https://php.lobsterdata.com/info/DataSamples.php); keep them outside the repository, because no
licence there allows passing them on.

## Live server

```bash
npm ci && npm ci --prefix web     # once
npm run serve                     # then open http://localhost:8080 in two browser windows
```

One market for everybody who opens the page. The server is the durable exchange with a few HTTP calls in front of it
(`src/server`). It uses only Node's own modules.

1. **Orders** go to `POST /api/orders`. The server checks who sends them and whose order is cancelled or amended, numbers
   new orders, and hands the command to the exchange: log it, fsync, then apply. Everything else is the engine's answer.
   An amend names the whole order (`newTotalQty`), because it can fill before the request arrives. (D87)
2. **An order that is sent twice is still one order**, if it has a `ref`: a number that its sender chose. The log keeps it.
   When the same command comes again with it, nothing happens, and the answer names the place of the first one, also after a
   restart. So if an answer gets lost, the page sends the same command again (`src/server/sender.ts`). After ten seconds it
   stops and says that the order is not confirmed, because a later order may not be what the trader wants any more. Try it:
   stop the server, place an order, and start the server again. (D59, D60)
3. **Every browser is a replica.** (In a market with a long history it begins with the server's state, see D81.) It gets the log, line by line as it is in the file, and replays it through the same
   engine (`src/server/replica.ts`). So the book, the queue, the positions and the chart come from the code that also runs
   without a server. The server adds its state hash now and then, and the page shows after which event both were equal.
4. **New events come by long poll.** `GET /api/log?after=<seq>&crc=<its checksum>` answers at once if there are newer
   events and otherwise waits for the next one. Every request says where the client is, so after a lost connection it goes
   on from there, and no event is missed or applied twice.
5. **Names**: whoever takes a name first has it. The answer is a token that later requests carry. It is good for an hour, the page gets
   a new one in time, and "Sign out elsewhere" makes all others worthless. A password is a trader's own choice, or the operator's rule. (D75, D95) Everybody can read the log, so it does not
   have the name in it but a pseudonym like `T-7K2M9QX4`. The trader sees his own name, and only the operator sees all of them. (D91)
6. **After a crash** the server recovers as described [above](#how-recovery-works), and the open pages go on by themselves.
   Try it: kill it while you trade, and start it again. If the market is damaged, the server says so and does not start.
7. **One program per market.** The server holds a lock of the operating system on a file in the directory of the market. A
   second server, `recover` and `simulate --dir` stop there, whatever name they use for the directory. (D64)
8. **The house**: two simple traders keep some orders in the book while somebody is connected, so that a visitor who is
   alone finds a market. They are seeded, and their orders are in the log like all others. `npm run serve -- --no-house`
   leaves them out, so that they do not take an order that was meant for somebody else.
9. **One client can't take everything**: connections, places for waiting, new names, requests and long answers are counted, and every number has
   its reason in [docs/security.md](docs/security.md). Requests are read strictly, and only under names that the server was told. (D76, D77)
10. **All of it is on one machine**, unless you want three. If the disk of this machine dies, the market is gone. With three, every confirmed
    order is on two disks, and the operator chooses another leader if one dies: [docs/cluster.md](docs/cluster.md). (D83 to D86)

At the start the server prints a second link for its operator, who can change the market phase, for example to hold a
closing auction with everybody. If something goes wrong he can halt the market, cancel all orders of one trader or of everybody, and disable a trader:
[docs/halt.md](docs/halt.md). `--lan` also lets other devices of the same network in. The market is kept in `data/market`.

**On the internet.** GitHub Pages only serves files, so it can't run this. Two ways that can:

- From your own computer, for as long as it is on: `cloudflared tunnel --url http://localhost:8080` prints a public address
  ([cloudflared](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), no account needed). Then start the server with that name:
  `npm run serve -- --name <some-words>.trycloudflare.com --proxy`.
- On any host for Node programs: build with `npm ci --include=dev && npm ci --include=dev --prefix web && npm run serve:build`,
  start with `node dist/cli/serve.js --host 0.0.0.0 --name <name of the site> --proxy --dir <directory>`. The port comes from the
  variable `PORT`. If the host does not keep the directory, the market begins again whenever the program is started again.

What this protects against, what it does not, and what to do if a secret got out: [docs/security.md](docs/security.md).

(D58)

## What is tested and how

[SPEC.md](SPEC.md) lists every rule and invariant with the test that checks it (`file` > "test
name"). `test/spec.test.ts` fails if a row points at a file or test that does not exist, or if an
invariant in `test/support/invariants.ts` is missing from SPEC.md.

| Area | How it is checked | SPEC rows | Run |
|---|---|---|---|
| Matching rules, order types, amend, STP | expect-style stories: each step prints the command, the outputs and the book, pinned as an inline snapshot; every story runs on the reference book, the real book and the real book with a tick ladder | M, I | `npx vitest run test/stories` |
| Real book = reference book | generated command sequences (fast-check); outputs and snapshot compared after every command; the failing case is shrunk to a minimal sequence | V | `npm run test:prop` |
| Invariants | checked after every generated command: not crossed, quantity conserved per order, FIFO, no empty levels, level totals, list links, id map, everybody's list of orders, FOK all-or-nothing, post-only never takes, no self-trade, amend priority, lifecycle state, level index bookkeeping | V | `npx vitest run test/book` |
| Risk gate | examples per limit, and a property that no accepted order breaks a limit | K | `npx vitest run test/risk` |
| The engine against its rules, without its own code | a third market written from the rules only (exact integers, no imports), checks from the outside, and markets that are related in a known way | X | `npx vitest run test/model` |
| Auction | worked uncross examples, a brute-force reference uncross with its own tie-break code, properties (maximum volume, nobody filled beyond their limit, at most one partial fill per side, book not crossed after the uncross), seeded random close pinned against an independent RNG | A | `npx vitest run test/auction` |
| Halts and mass cancels | stories that both engines tell word for word alike; every state of a small market, with every command in it; crashes after every byte of a mass cancel, and disks that take only a part of it; real HTTP requests that overtake each other; three machines whose leader is lost at a chosen moment | H | `npx vitest run halt haltWorld marketBeforeHalts` |
| Log and versions | exact round trip, append-only writes, bad lines reported with line numbers, v1/v2/v3 logs load (CRC mismatches: see durability) | G | `npx vitest run test/log` |
| Replay and hashing | live run -> log -> replay gives the same outputs, hash and checkpoints; `step` never mutates its input; the core uses no clock, randomness or I/O | R | `npx vitest run test/replay test/engine test/purity.test.ts` |
| Durability and recovery | fault injection on an in-memory file system: power cuts that keep only fsynced bytes, a torn log at every offset, every flipped bit of a log, flipped bytes in snapshots, failed fsyncs, a recovery that is stopped before every step; and the kernel lock with real processes | D | `npx vitest run test/storage` |
| Durable exchange as a whole | seeded simulation of commands and faults, checked against an in-memory oracle; the simulator itself is tested on an exchange that is broken on purpose | S | `npx vitest run test/sim` or `npm run sim` |
| Three machines | every rule by itself; seeded runs with power cuts, bad networks, full, damaged, burnt and old disks; every order of steps within very small bounds; real connections | Z | `npx vitest run test/cluster`, `npm run cluster:sim -- --seeds 10000`, `npm run cluster:sim -- --all`, `npm run tla` |
| Three machines (a model) | all situations within bounds, with all rules and without each single one; the search itself is compared with a slow and simple one, and the design document with the model | Q | `npx vitest run test/machines` or `npm run machines` |
| Market data and positions | L2 and L3 clients rebuilt from the feed equal the engine book after every event; positions always sum to zero and match the risk gate's positions | F, P | `npx vitest run test/marketdata test/projection` |
| Real market data adapter | generated engine runs written as LOBSTER files by an independent writer and read back: exact book, partial depth, start in the middle, one wrong number found at its row | LB | `npx vitest run test/adapters` |
| The whole engine, against another language | the sample log and seeded random logs (all log versions, very large numbers, damaged records) replayed by this engine and by the OCaml one with both of its books: every output, every state hash and the final state must be the same bytes | O | `npm run ocaml:diff` |
| The programs themselves | `serve`, `recover` and `simulate --dir` as real processes: the lock, a damaged market, exit codes and messages | N | `npx vitest run test/cli/programs.test.ts` |
| Live server | real HTTP requests; generated commands of several traders with clients that ask at any time, get events twice, and see the server lose its power: every client must end with the server's state | N | `npx vitest run test/server` |
| Price-level structures | sorted array and tick ladder give identical outputs, snapshots and hashes | L | `npx vitest run test/book/ladder.prop.test.ts` |
| Types | type-level tests: misuse (a raw number as a `Price`, a transition out of a finished order) does not compile | - | `npm run typecheck` |
| The tests themselves | mutation testing (Stryker); every surviving mutant is explained in [docs/mutation-notes.md](docs/mutation-notes.md) as a fixed gap or an equivalent mutant; planted bugs are in [BUG_DIARY.md](BUG_DIARY.md) | - | `npm run test:mutation` |

```bash
npm install
npm run typecheck        # strict TypeScript, incl. type-level tests
npm test                 # all tests: unit, stories, snapshots, properties, fault injection
npm run test:prop        # property tests only
PROP_RUNS=5000 npm run test:prop -- --testTimeout=0   # more generated cases
PROP_SEED=<seed> PROP_PATH=<path> npm run test:prop   # replay one exact failure (printed on failure)
npm run sim -- --seeds 500                            # simulate the durable exchange under faults
npm run chain -- data/market                          # is the log still the one that was written?
npm run stress -- --events 300000                     # long logs, large events, kills, no memory, with real processes
npm run ocaml:diff                                    # the same logs through the OCaml engine (needs OCaml)
npm run test:mutation    # slow; also a manual GitHub Actions workflow
```

On Windows PowerShell, set the variables first: `$env:PROP_RUNS=5000; npm run test:prop -- --testTimeout=0`.

Try the exchange on the sample log:

```bash
npm run replay -- examples/sample.ndjson                       # final book, state hash, positions
npm run replay -- examples/sample.ndjson --until 10            # book right after event 10
npm run replay -- examples/sample.ndjson --every 25 --verify examples/sample.checkpoints.ndjson
npm run feed -- examples/sample.ndjson                         # public L2 market-data feed
npm run feed -- examples/sample.ndjson --level 3               # order-level (L3) feed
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
npm run bench:engine                            # every kind of command, records, hashes; see src/cli/benchEngine.ts
npm run bench:large                             # storage: a long log, large events, snapshots, memory; see src/cli/benchLarge.ts
npm run bench:server                            # orders and waiting clients over HTTP; see src/cli/benchServer.ts
```

To see if a change made something slower, on the same computer with nothing else to do:

```bash
npm run bench:engine -- --save before.json      # before the change
npm run bench:engine -- --compare before.json   # after it: ends with code 1 if something is more than twice as slow
```

No test looks at a clock, because the numbers of a busy machine differ by more than most changes. What was once too slow is covered by tests that count
the work: that records of a snapshot are not parsed, that a trade does not copy all positions, how large a state is, how many bytes a ref needs.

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

- **Which market**: the page looks for a server behind it. With one, the Trade page is the server's market
  ([live server](#live-server)). Without one, as on the live site, the tab has an exchange of its own, and what follows
  describes that.
- **Sign in**: you type a trader name. On a server you can also make an account with a password, and come back to it on any computer. The name is
  kept in `sessionStorage` and only tags the orders you place, so the UI can show which are yours.
- **Trade**: the exchange starts from `examples/sample.ndjson`; every order, amend, cancel and phase
  change you make becomes a new event. The ticket offers limit (optionally post-only), market, IOC
  and FOK, and the self-match prevention mode. Your open orders can be amended (new price and/or
  whole quantity) or cancelled. The order book is rebuilt from the public feed by `MarketDataClient`;
  the queue at a price is the engine's own snapshot.
- **Market phase**: move the market through pre-open, continuous, the closing auction (order input,
  no-cancel, random close with a seed) and closed. During the auction the panel shows the band, the
  indicative uncross price and volume from the feed, and the waiting at-auction orders.
- **Positions**: position, average entry (exact fraction) and realised PnL per trader, folded from
  the engine's events and outputs.
- **Replay & verify**: step through the sample log, see the book and state hash at any seq, and
  verify every checkpoint against `examples/sample.checkpoints.ndjson`. A checkbox changes one event
  by one lot, and verify then fails at the first checkpoint after it. You can also load your own log
  and checkpoint files.
- **Crash test**: run a seed of the simulator and step through its orders, power cuts, failed fsyncs and flipped
  bits, with the log and the snapshots on the simulated disk after every step, and what a restart would do with them now. Undo
  one fix in recovery (B4, B5 or B6), and the same simulator finds the bug again and shortens it to a few steps. (D57)
- **Real data**: rebuild the book from a LOBSTER file pair, next to the published book, row by row. It starts with the
  hand-written example; you can choose two real files, which are read in the browser tab only.

Run it locally:

```bash
cd web
npm install
npm run dev
```

## Bug diary

Real bugs that were found (B1: the log reader crashed on a command type named like an inherited property; B2: a
limit order that traded on arrival rested in the wrong lifecycle state; B3 to B7: durability promises that broke
around a restart, found by the simulator; B8 and B9: the auction with numbers near 2^53, found by the OCaml engine;
B10: the LOBSTER reader and times with too many digits, found by the first real file; B11: recovery cut a log that a
newer version had written; B12, B13: a double click that gave two orders, and a page that was older than its server, both
found in a browser; B14 to B20: a damaged log that lost its good records, too, histories that got mixed, and two programs on one
market) and bugs planted on purpose to check that the tests catch them, each with the minimal
failing sequence and the fix: [BUG_DIARY.md](BUG_DIARY.md).

## Tradeoffs and rejected alternatives

Notation: L = price levels on one side of the book, R = resting orders, F = fills produced by one
incoming order, U = order ids accepted so far.

- **Sorted array of price levels vs balanced tree**: chose a sorted array (best price last) for
  simplicity. Matching costs O(1) per fill: the best level is the last array element and the oldest
  order is the head of that level's FIFO list, so one incoming order costs O(F). Looking up a level
  by price is a hash `Map` lookup. Cancel never scans the book: it finds the order by id and unlinks
  it; removing a non-best empty level is O(L). Adding a new level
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
- **FIFO lots vs average cost for PnL**: FIFO keeps realised PnL an integer number of ticks x lots
  and the average entry an exact fraction; average-cost accounting would make PnL a fraction. (D35)
- **Feeds by diffing the book**: the L3 feed, like L2, compares the book before and after each event
  by order id instead of translating outputs, so an order that lost its place is simply Removed then
  Added. Simpler to trust, more work per event. (D16, D36)
- **A checksum per log record**: CRC-32 over the record's exact text catches any changed character, so recovery can tell a
  damaged record from a write that was not finished. (D38, D63)
- **Hashes of the log in a file next to it, and not a hash in every record**: the same protection against a changed log, and the format, the older logs and the other
  readers stay as they are. (D97)
- **Refuse a damaged log instead of cutting it**: a market that asks before it starts is a nuisance; one that starts without
  a part of its confirmed orders is worse. (D63)
- **The lock that SQLite takes instead of a native module**: Node has no function for a lock on a file, but its built-in SQLite
  uses one on every system. (D64)
- **Stop on a failed fsync instead of retrying**: after a failed fsync the data may already be gone,
  so a retry could report success for lost data. (D39)
- **Snapshot + log replay for recovery**: a snapshot holds the canonical state and its hash and is
  written temp -> fsync -> rename -> fsync dir; recovery replays only the log after it. (D40, D41)
- **Auction tie-breaks fixed in code**: maximum volume, then minimum surplus, then market pressure,
  then the price closest to the reference, so the uncross price never depends on input order. The
  reference uncross has its own tie-break code, so the two can disagree when one is wrong. (D43)
- **Mutation testing without the TypeScript checker**: TypeScript 7 (the native compiler) has no JS
  compiler API for Stryker's checker, so mutants that would not compile are run and killed at run
  time instead of being filtered out first. (D25)

## Known limitations

- One symbol. One process runs the whole market, on a single machine or on each of three.
- An account on the server is a name with a password: nobody proves who they are, there is no second factor, and only the operator can help somebody who has lost it. The server speaks
  plain HTTP, so TLS is the task of the host or tunnel in front of it. Its limits are for each address, so they do not stop somebody
  with very many. Nobody from outside has examined it ([docs/security.md](docs/security.md)).
- A browser that joins an old market begins with the state that the server gives, so it has to trust the server for what was before, until somebody presses
  "Replay all of them" (D81). And everybody sees the whole log, and in it which orders come from the same trader, although not who he is; a real exchange publishes
  neither. (D58, D91)
- Every page that is open on the server keeps one connection. Over HTTP/1.1 a browser opens only six to one address, so at
  most six windows of the same browser can be in the market. (D58)
- The risk gate has static limits per participant (max order qty, max position, price collar); no
  margin and no credit.
- The market is halted by a person and not by itself when prices jump. The orders of somebody who is gone stay, unless he has asked for the timer; and that timer is the best that a server
  can do from outside, no promise (D88, D94).
- In the closing auction two orders of the same trader can trade with each other: self-match prevention is for continuous trading only, on purpose (D43). The auction is modelled
  on HKEX's closing auction session, not copied exactly: the operator gives the reference price,
  and the random close counts events, not time (the engine has no clock).
- Every price, quantity and position is exact, up to 2^53 - 1, and so are all trades. An order that would bring a trader beyond that is refused.
  Only totals over several traders can be above it (a level in the feed, the volume that an auction reports). They are rounded then,
  because JavaScript numbers are doubles. (D54, D74)
- With one machine the market is gone if its disk dies. With three ([docs/cluster.md](docs/cluster.md), D83) it stands still until a person has chosen another leader, two of
  them have to reach each other, and every event is written twice on each. It was tried with simulated disks, with a model within small bounds, with
  processes on one computer, and once on three separate virtual machines of a cloud. That was a matter of minutes, all three were in one region, the network was
  cut inside a machine, and the old disk was an old copy of the data folder; [what it showed, and what not](docs/cluster.md#on-three-separate-virtual-machines).
  Nobody else has examined it.
- A damaged log can't be repaired here, only refused or cut. The market can't go on from a good snapshot behind the damage either,
  because every browser replays the log from its first event (D63).
- The market lock was tried on Linux only. On a network drive, or between a virtual machine and its host, it may not hold; then
  the second writer is only noticed when it writes ([docs/storage.md](docs/storage.md)).
- A failed fsync stops the exchange. After a failed fsync some kernels drop the unwritten data but still show it to
  readers; reopening without a reboot then trusts data that is not on the disk (D49).
- The TLA+ models are checked within small bounds, which is no proof for larger markets. That recovery does what its
  model says is checked by hand. The model of matching has no auction, FOK, post-only or collar ([docs/tla.md](docs/tla.md)).
- The OCaml engine covers books, risk gate, phases, auction and reading logs. Snapshots, recovery, feeds and PnL
  exist only in TypeScript.
- The LOBSTER reader has read one real day of one stock. That day has no trading halt and no cross trade; these
  are only tested with written files. A file cannot show orders from before it starts, hidden orders or anything
  below the published levels (D53).
- The simulated disk models power cuts, torn writes, failed fsyncs and flipped bits, but not a disk that
  reports success for data it did not write.
- Without a server the web app keeps its log in memory, so a page reload starts again from the sample log.
- With the default sorted array, adding or removing a non-best price level is O(L) in the worst case
  (array insert/remove shifts entries). The tick ladder avoids that inside its band but needs memory
  for the whole band. A mass cancel takes all of its levels out together (D89).
- The state hash goes over every order id ever accepted: O(R + U). U only grows, because the used ids are kept forever to
  reject reuse. So a checkpoint takes longer the older a market is. The server takes them less often then, but while it makes one,
  or writes a snapshot, every order waits (D68, D69).
- The server remembers the ref of every command for ever, in memory: a few bytes for each of them, outside the heap (D59, D80). So one market can't go on without an end:
  [what only grows](docs/monitoring.md#what-only-grows) says how to work out when it is too much, and what to do then.
- Opening a market reads its whole log, because that is how damage in old records is found (D63). With a snapshot most of it is only checked, not
  parsed (D78), but the time still grows with the log.
- The pure `step` copies the whole book per event; the live path uses `stepInPlace` instead.
- The L2 and L3 feeds diff the whole book before and after each event.
- No performance numbers are published, because they would be the ones of one machine. [How to measure](#how-to-measure) says how to get your own.
- A few mutants survive mutation testing; each is explained as equivalent in docs/mutation-notes.md.

## Layout

```
src/domain/       types, Book interface, order lifecycle helpers
src/reference/    naive reference book and brute-force auction uncross
src/book/         real order book, level index (sorted array / tick ladder), ASCII renderer
src/engine/       pure engine step: sequence check, phases, risk gate, book
src/auction/      trading phases, price band, random close, uncross
src/risk/         pre-trade risk gate
src/sequencer/    sequencer, clocks
src/log/          NDJSON event log writer/reader, CRC-32
src/storage/      FileSystem interface (Node and in-memory), snapshots, recovery, the lock on a file
src/exchange/     live run and durable run: sequencer -> log -> engine
src/replay/       replay, state hash, checkpoints
src/marketdata/   L2 and L3 feed publishers and clients
src/projection/   positions and PnL
src/adapters/     LOBSTER files: parser, book rebuild, comparison with our engine
src/bench/        seeded benchmark workload, long logs
src/sim/          fault simulator: seeded plans, simulated disk, oracle checks, shrinking
src/server/       the live server: shared market, names, HTTP, limits, settings, numbers for monitoring, the sender and the replica in the browser, the house
src/cluster/      three machines at work: protocol, journal, connections, the leader's desk, a simulator and a search over the real code
src/machines/     the first design of three machines as a model: rules, promises, and a search that tries every order of steps
src/cli/          replay, feed, simulate, recover, bench, benchLarge, sim, stress, lobster, serve, cluster, clusterSim, machines
test/             stories, unit, property, fault-injection and type-level tests
examples/         sample log + checkpoints (older checkpoint versions kept as .vN.), a tiny LOBSTER file pair
ocaml/            the same engine in OCaml, with its own tests
docs/             design notes, storage, security and stopping the market for operators, mutation notes, the TLA+ models, the OCaml engine, three machines: the guide and the first design
spec/             TLA+ models of recovery, of matching and of three machines
scripts/          runs the model checker, mutation testing for the OCaml engine
web/              browser app (Vite + React) on top of src/
```

## License

MIT - see [LICENSE](LICENSE).
