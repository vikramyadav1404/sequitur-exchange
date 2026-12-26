# Architecture

How the parts of Sequitur fit together, how one order travels through them, and where the code is. The data structures, their
complexity and the reasons behind them are in [design.md](design.md).

## Overview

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

The sequencer writes every event to the log before the engine sees it, so the log alone is enough to rebuild the state. A live run
and a replay call the same function, `stepInPlace`, on the same events.

## Components

- **Domain types** (`src/domain`). Prices and quantities are integers: ticks and lots. `Price`, `Qty`, `OrderId`, `ParticipantId`
  and `SeqNo` are branded types, so one can't be passed for another. Commands and outputs are discriminated unions with exhaustive
  switches. The lifecycle of an order is a type as well: `Resting | PartiallyFilled` while it is live, `Filled | Cancelled` when it
  is finished.
- **Reference book** (`src/reference`). One array, sorted again on every match, and a brute-force auction uncross. Slow on purpose,
  simple enough to be obviously correct, and never optimised.
- **Order book** (`src/book`). Price levels behind a `LevelIndex` (a sorted array or a tick ladder), a FIFO linked list per level,
  and a map from order id to node, so a cancel never scans the book. Each participant's orders are also a list of their own, for
  mass cancels and for checking position limits.
- **Engine** (`src/engine`). `step(state, event) -> { state, outputs }`. It checks the sequence number, the trading phase and the
  risk gate, and then calls the book or the auction.
- **Auction** (`src/auction`). Phase transitions, the price band, the seeded random close and the uncross.
- **Risk** (`src/risk`). Limits per participant, checked before an order reaches the book.
- **Sequencer and log** (`src/sequencer`, `src/log`). Sequence numbers without gaps, and one checksummed JSON line per event. The
  reader validates every line back into typed commands.
- **Storage** (`src/storage`, `src/exchange/durableExchange.ts`). A `FileSystem` interface, implemented by the real disk and by an
  in-memory one that can simulate power cuts; snapshots; recovery. See [crash-recovery.md](crash-recovery.md).
- **Replay** (`src/replay`). Rebuilds the state from the log, hashes a canonical form of it with SHA-256, and compares checkpoints.
- **Projections and market data** (`src/projection`, `src/marketdata`). Positions and PnL, and the L2 and L3 feeds, each feed with a
  gap-free sequence of its own.
- **Server** (`src/server`). One market for everyone who opens the page. See [operations.md](operations.md).
- **Cluster** (`src/cluster`). The same market on three machines. See [cluster.md](cluster.md).

The same engine exists a second time in OCaml, from the types to the log reader: [ocaml.md](ocaml.md).

## From command to state, and back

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

Colours in the diagrams on this page: blue is input, violet the log, orange the matching core, green market data, yellow replay, pink
the web app and grey the command-line programs.

Replay sends the logged events through the same `stepInPlace` as the live run and hashes the state at fixed intervals.
`firstMismatch` names the first checkpoint that differs, so you learn where two runs diverged, not only that they did.

## Who calls what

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

The command-line programs and the web app call the same code in `src/`. The web app does not reimplement the engine. In the browser,
`web/vite.config.ts` replaces `node:crypto` with a SHA-256 shim that hashes the same bytes, so state hashes match those of the command
line. `node:fs` is replaced with stubs that throw. The shared code reaches it only through `src/storage/nodeFs.ts`, which the web app
never calls: it keeps its log on the in-memory file system.

## One event, end to end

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

This is one `NewLimit` order in the web app, the one caller that runs all of these steps in a single call. The command-line programs
run the same steps in parts: `simulate` uses `LiveExchange`, and `feed` runs `stepInPlace` and `FeedPublisher` over a saved log.

## Source layout

```
src/domain/       types, Book interface, order lifecycle helpers
src/reference/    naive reference book and brute-force auction uncross
src/book/         real order book, level index (sorted array / tick ladder), ASCII renderer
src/engine/       pure engine step: sequence check, phases, risk gate, book
src/auction/      trading phases, price band, random close, uncross
src/risk/         pre-trade risk gate
src/sequencer/    sequencer, clocks
src/log/          NDJSON event log writer/reader, CRC-32
src/storage/      FileSystem interface (Node and in-memory), snapshots, recovery, the hash chain, the kernel lock
src/exchange/     live run and durable run: sequencer -> log -> engine
src/replay/       replay, state hash, checkpoints
src/marketdata/   L2 and L3 feed publishers and clients
src/projection/   positions and PnL
src/adapters/     LOBSTER files: parser, book rebuild, comparison with our engine
src/bench/        seeded benchmark workload, long logs
src/sim/          fault simulator: seeded plans, simulated disk, oracle checks, shrinking
src/server/       the live server: shared market, names and passwords, HTTP, limits, settings, metrics, the browser's sender and replica, the house traders
src/cluster/      three machines: protocol, journal, connections, order handling, a simulator and an exhaustive search over the real code
src/machines/     a model of the first three-machine design: rules, promises, and a search that tries every order of steps
src/cli/          the programs: serve, replay, feed, simulate, recover, chain, sim, stress, cluster, clusterSim, machines, lobster,
                  ocamlDiff, bench, benchEngine, benchLarge, benchServer
test/             unit, property, story, fault-injection, integration and type-level tests
examples/         a sample log with checkpoints (older checkpoint versions are kept as .vN.), a tiny LOBSTER file pair
ocaml/            the same engine in OCaml, with its own tests
docs/             this documentation; README.md is the index
spec/             TLA+ models of recovery, matching, amends and three machines
scripts/          the TLA+ runner, and mutation testing for the OCaml engine
web/              the browser app (Vite + React) on top of src/
```
