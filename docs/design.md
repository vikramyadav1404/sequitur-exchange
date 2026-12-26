# Design

The data structures, their complexity, and the arguments behind them. For the components and the way an order takes through them, start with
[architecture.md](architecture.md). Entries like D45 refer to [DECISIONS.md](../DECISIONS.md).

## 1. Data structures and complexity

### Domain

- `Price`, `Qty`, `OrderId` and `SeqNo` are numbers at runtime, and `ParticipantId` is a validated string, but they are distinct types at
  compile time (branded with a `unique symbol`). The only way to make one is a validating constructor that returns a `Result`, so a float, or
  a zero or negative quantity, can't get into the domain.
- `Command = NewLimit (optionally postOnly) | NewMarket | NewIOC | NewFOK | Cancel | Amend`. The engine also takes the control commands
  `ConfigSet` (risk config), `PhaseChange`, `Halt`, `Resume` and `OperatorCancel`, a participant's `CancelAll` (D88), and `Disable` and
  `Enable` (D92).
- `Output = Accepted | Rejected | Fill | Cancelled | Amended | Reduced | PhaseChanged | PhaseChangeRejected | Uncrossed | Halted | Resumed |
  AllCancelled | CancelAllRejected`.
- New-order commands carry a `participant` (D19). `Accepted` and `Rejected` carry the `orderId` of their command (D20).
- The lifecycle of an order is a type: `Resting | PartiallyFilled` while it is in the book, `Filled | Cancelled` afterwards. Only the live
  states have transitions (D21).
- Every switch over these types ends in `assertNever`, so adding a variant breaks the build at every place that must handle it.

### Reference book (`src/reference/referenceBook.ts`)

One array of resting orders, each with an arrival counter. To match, it filters the opposite side and sorts it by (price, arrival) every
time. A match costs O(R log R). That is deliberately naive, because the job of this book is to be obviously right.

### Real book (`src/book/orderBook.ts`)

```
side (bids or asks)
 +- levels: LevelIndex<Level>   default SortedLevels:
       prices: Price[]           sorted, BEST PRICE LAST  (bids ascending, asks descending)
       Map<Price, Level>
       Level { price, head, tail, totalQty }
          head <-> node <-> node <-> tail     doubly linked FIFO (head = oldest)
book
 +- byId: Map<OrderId, node>               node knows its level, participant, lifecycle state
 +- byOwner: Map<ParticipantId, list>      a second list through the same nodes: all resting orders of one participant (D89)
 +- usedIds: Owners                        every id ever accepted (or reserved by the auction) -> participant,
                                           in blocks of 1024 neighbouring ids, 4 bytes for an id (D68)
```

L is the number of price levels on one side, R the number of resting orders, and U the number of order ids accepted so far.

| Operation | Cost | Why |
|---|---|---|
| Best level | O(1) | last element of `prices` |
| Fill against the best maker | O(1) | head of the best level's list |
| Remove the emptied best level | O(1) | `prices.pop()` |
| Add to an existing level | O(1) | map lookup, then append at the tail |
| Add at a new price | O(log L) + O(L) | binary search, then array insert. O(log L) if it becomes the new best, because the binary search still runs |
| Cancel | never scans the book | `byId` lookup and unlink. Removing an empty level that is not the best is O(L) (binary search and array shift), and O(1) inside a tick ladder's band |
| Mass cancel for one participant | O(k log k) + O(L) | the participant's k orders, sorted by price. All levels that became empty are removed in one pass over the prices of each side (D89) |
| Open quantity of one participant, for the position limit | O(k) | the participant's own list (D89) |
| Mass cancel for everybody, snapshot | O(R) | walks every level |

Why an array and not a balanced tree: it is far less code, it is easy to check, and activity concentrates near the best price, where matching
and removing the best level are O(1). A tree would only win with many new or emptied levels far from the best price.

### Price-level index (`src/book/levelIndex.ts`, D45)

The book talks to its levels only through `LevelIndex` (`get`, `add`, `delete`, `deleteAll`, `best`, `walk`, `size`), so the structure can be
swapped. `SortedLevels` is the array above, and the default. `TickLadder` is an array of slots indexed by `price - lo` over a band that is
chosen at construction, plus the index of the best occupied slot. Prices outside the band live in a `SortedLevels` overflow.

| Operation (tick ladder, price inside the band) | Cost | Why |
|---|---|---|
| Find, add or remove a level | O(1) | slot index = price - lo |
| Best level | O(1) | the best slot is tracked (the overflow above the band is checked first) |
| Remove the best level | O(gap) | scans slots towards worse prices to the next occupied one |
| Memory | O(hi - lo) | one slot per tick in the band, used or not |

`test/book/ladder.prop.test.ts` checks that both structures give identical outputs, snapshots and engine state hashes. Every test that runs on
all books also runs on a ladder with a narrow band (98..102), so that the overflow path is exercised too.

## 2. Determinism argument

The same log always gives the same state, because of four properties:

1. **Total order.** The sequencer gives every command a unique `seq` without gaps before it is processed, and writes it to the log first. The
   engine refuses any event that is not `lastSeq + 1`, so there is exactly one order of processing.
2. **Pure core.** `src/book`, `src/engine`, `src/reference`, `src/risk` and `src/projection` use no clock, no randomness and no I/O. A test
   scans these folders for `Date.now`, `Math.random`, `node:` imports, `process.` and the like. The sequencer injects the time (`ts`) and
   stores it in the log, but matching never reads it.
3. **No hidden ordering.** Matching depends only on price and arrival. Maps are used only for lookup, and never iterated to decide anything
   that reaches the output or the hash.
4. **Integers only.** No floating-point rounding can differ between runs or machines.

If someone added `Date.now()` to the engine, a live run and a replay would read different times. Any decision based on the time would then
differ, the state hashes would diverge, and both the replay property test and the purity scan would fail.

## 3. Replay and hashing

- The canonical state (hash format v7, D92) is
  `{"lastSeq":N,"bids":[[price,[[id,qty,participant],...]],...],"asks":[...],"usedIds":[...],"risk":{...},"phase":[...]}`.
  It consists of arrays in a fixed key order: bids and asks from best to worst, orders in FIFO order, used ids sorted, and a resting post-only
  order marked. The exact form is the contract comment at the top of `src/replay/replay.ts`.
- Three keys follow only when they matter, so that older logs keep their hashes:
  - `"filled":[[id,lots],...]`, from the first amend that names a whole order. From then on, what an order has filled decides about later
    events. Without such an amend the text is that of format v4.
  - `"halted":N`, while the market is halted (format v6): the event that halted it. Otherwise the text is that of format v5.
  - `"disabled":[[participant,N],...]`, while somebody is disabled (format v7).
- Each time state was added (participant v2 D23, risk v3 D34, phase v4 D44), the old checkpoint file was kept as
  `examples/sample.checkpoints.vN.ndjson`, and the current one was regenerated with the command-line program. Formats v5, v6 and v7 changed
  no hash of an older log, so there was nothing to keep.
- Not state, and so not hashed: the log format version, the durability policy, the price-level structure (sorted array or tick ladder), and
  timestamps.
- `stateHash = SHA-256(canonical)` in hexadecimal, through `node:crypto`.
- A checkpoint `{ seq, stateHash }` is written after every event whose seq is divisible by N.
- `replay(log, { until })` rebuilds from an empty state. `--until` shows the market at an earlier event.
- `--verify` compares saved checkpoints with a fresh replay and reports the first mismatch, so you can find *where* two runs diverged, not just
  *that* they did.
- The live run uses the same `stepInPlace` as replay. A property test runs generated commands live, writes the log, replays it several times, and
  requires the same final hash and the same checkpoints every time.

## 4. Market-data feed

- L2 messages are `Trade { seq, eventSeq, price, qty, aggressorSide }` and `L2Update { seq, eventSeq, side, price, newTotalQty }`. A total of 0
  means that the level was removed.
- `seq` is the feed's own counter without gaps, and `eventSeq` links back to the engine event. A separate counter is needed because many events,
  such as rejects and unknown cancels, publish nothing.
- L2 updates come from comparing the aggregated book before and after each event: every level whose total changed is published. Trades come
  first, in fill order, then bids from best to worst, then asks from best to worst. No order ids are published.
- The client keeps its own price -> quantity maps, built from the feed only. If a message's `seq` is not `lastSeq + 1`, because one was lost or
  duplicated, the client reports the gap and marks itself as stale.
- A property test checks after every event that the client's L2 book equals the engine's book aggregated to L2.
- During the closing auction the L2 feed also publishes `Indicative { price, volume, imbalance, imbalanceSide }` after every event: what the
  uncross would do right now.
- The L3 feed (`src/marketdata/l3.ts`, D36) has `OrderAdded`, `OrderReduced`, `OrderRemoved` and `Trade` with the maker's id, from a comparison
  by order id. An order that lost its place is removed and then added, so the client's FIFO order matches the engine's. No participant is
  published.
- Real data (`src/adapters`, D52) uses the same messages: LOBSTER rows become L3 messages, and the client's best levels are compared with the
  published book after every row. Quantity whose orders the file never showed is kept as one unknown order per level (D53).

## 5. Engine pipeline

`stepInPlace(state, event)` works in this order:

1. `event.seq` must be `lastSeq + 1`, otherwise it throws `SequenceError` (D13).
2. In the random-close stage, if this event reaches the seeded close, the auction uncrosses first and the phase becomes Closed. The event is then
   handled as in Closed (D42). In a halted market the close waits (D88).
3. Control commands:
   - `ConfigSet` replaces the risk config (D33).
   - `PhaseChange` follows a fixed transition table and is rejected otherwise (D42).
   - `Halt` and `Resume` set and end the halt, a flag on top of the phase (D88).
   - `OperatorCancel` takes orders out of the book in every phase (D88). `Disable` does the same, and puts the participant on the list of those
     whose new orders are refused (D92).
4. Order commands. In a halted market only cancels continue, and everything else is rejected (D88). So is every new order of a disabled
   participant (D92). What continues depends on the phase:
   - Continuous: the risk gate (D32), then the book.
   - PreOpen and Closed: only cancels.
   - ClosingAuction: the auction rules, in which orders rest without matching (D43).
5. After the book, the risk state takes in the fills (positions, last trade price).

The book itself knows nothing about risk or phases, and a test checks that `src/book` and `src/reference` never mention the risk gate. The rules
for a single order live in the book:

- Fill-or-kill checks before it changes anything (D27).
- Post-only rejects instead of crossing (D28).
- An amend keeps the queue place only at the same price and with no more left than before (D29). Its quantity is that of the whole order,
  including what has filled (D87).
- Self-match prevention works by participant and has four modes (D30).

## 6. Closing auction

Modelled on HKEX's closing auction session (D42, D43). The phase state is
`ClosingAuction { stage: Input | NoCancel{lo,hi} | RandomClose{lo,hi,closeAt}, referencePrice, band, atAuction[] }`.

- **Input.** At-auction (market) orders wait in `atAuction`. Limit orders inside the band rest in the book without matching (`auctionRest`), so
  the book may be crossed until the uncross.
- **NoCancel and RandomClose.** No cancels or amends. New limits are accepted only between the lowest ask and the highest bid that were recorded
  when Input ended.
- **Random close.** `closeAt = changeSeq + 1 + (mulberry32(seed) mod window)`. The seed is in the log, so a replay closes at the same event, and
  whoever reads the log can work out that event in advance ([limitations](limitations.md#matching-and-the-auction)).
- **Uncross** (`src/auction/uncross.ts`). The candidates are every limit price plus the reference price. The rule picks the maximum volume, then
  the minimum |surplus|, then market pressure, then the price closest to the reference. At-auction orders fill first, then limits by price and
  FIFO. Every fill is at the one price, and unfilled at-auction orders are cancelled.
- **Reference.** `src/reference/referenceAuction.ts` counts demand and supply at every candidate by scanning every order, and has its own
  tie-break code.

## 7. Durability and recovery

[crash-recovery.md](crash-recovery.md) explains recovery step by step. This section names the parts of the code.

- **`FileSystem`** (D37) is an interface with two implementations: `nodeFs`, the real disk, and `MemoryFileSystem`, for the tests and the web app.
  The one in memory models a crash: the bytes of a file survive only up to its last `fsync`, and names survive only after an `fsync` of the
  directory.
- **Log v3** (D38): each NDJSON record carries a CRC-32 of its exact text.
- **`DurableExchange`** appends to the log, syncs it as the policy says (`per-event`, `group`, `batch:N`, `none`, D39, D98) and then applies the event. Every N
  events it writes a snapshot (temporary file, `fsync`, rename, `fsync` of the directory, D40). With `snapshotGrowth` it only moves a mark until
  the log has grown by that share (D69). A large snapshot is written in lines (`largeSnapshot.ts`). A failed `fsync` stops the exchange.
- **Long logs.** Nothing that opens a log holds all of it in memory (D66): `logFile.ts` reads it in pieces and cuts them at newlines, `LogScan`
  checks one line after the other, and the engine follows.
- **`recover(dir)`** (D41, D63) finds the longest valid prefix of the log and looks at what is behind it (`logEnd.ts`). A write that a crash cut
  short is copied to `log.cut-<seq>` and then cut off. Anything else is damage, and so is a snapshot ahead of the log: recovery throws
  `DamagedLogError` and changes no file, unless it is called with `acceptLoss`. The newest snapshot that verifies and belongs to this log saves
  the engine the events before it. Fault-injection properties check that the result is always the state after some prefix of the log, with its
  hash. A record with the right checksum that this version can't read is not cut: recovery throws and changes no file (D59).
- **A restart keeps the promises too** (D49). Any error stops the exchange until it is reopened. Recovery syncs the log and the directory before
  the exchange goes on. After an accepted loss, a snapshot beyond the valid log is renamed to `<name>.stale`, because the log goes on along
  another history. `owners` and `filled` in a snapshot have a hash of their own (D50), and `log` is a checksum over the log up to the snapshot
  (D63).
- **One program per market** (D64): `lockFile.ts` holds a kernel lock on `market.lock`, through an SQLite transaction that is never finished.
  `FileLogWriter` knows how long the log is, and writes only to a file of exactly this length.
- **The hash chain** (D97): `chain.ts` keeps the log's SHA-256 after some of its events in `log.chain`, and recovery compares the log with it.

What all of this takes for granted about disks and operating systems, and what to do with a damaged market: [storage.md](storage.md).

## 8. Positions and PnL

`src/projection/positions.ts` (D35) folds events and outputs into position, average entry and realised PnL per participant, using FIFO lots.
The average entry is an exact fraction, and the realised PnL is an integer. The projection reads only the log and the replay outputs, so it can be
rebuilt at any time. A property test checks that it agrees with the risk gate's own count of positions.

## 9. Simulation

`src/sim` (D48) runs `DurableExchange` on a simulated disk under a seeded mix of commands and faults.
[crash-recovery.md](crash-recovery.md#the-simulator) describes what it checks.

- `rand.ts`, `commands.ts` and `plan.ts` turn a seed into a `SimPlan`: the durability policy, the snapshot interval and a list of `SimStep`s. The
  plan is complete before the run starts, and any part of it is a valid plan.
- `simFs.ts` is `MemoryFileSystem` plus "fail the n-th `fsync` from now".
- `simulator.ts`: `simulate(plan, trace)` takes the steps one by one. It keeps the oracle's state, the text of every record that should be in the
  log, and how many events may not be lost (`survivesPowerCut()`: all of them with `per-event`, all but the last N-1 with `batch:N`, and up to the
  last snapshot or restart with `none`). Every restart compares the recovered state, the log file and the number of recovered events with these.
  The first difference ends the run and is returned as `{ step, reason }`.
- `shrink.ts` drops runs of steps, half of them first and then smaller ones, until no single step can be dropped any more.

Why the oracle can be trusted: it never asks recovery what should have survived. It compares the log file with the records it caused, character by
character, and replays them from the start, without snapshots. The same engine code runs on both sides, so an engine bug would not show here. That
is what the reference book and the other properties are for.

## 10. Live server

`src/server` (D58) puts one `DurableExchange` behind HTTP. [operations.md](operations.md#how-the-server-works) describes what it does, and this
section where that is in the code.

| Module | What it does |
|---|---|
| `market.ts` | Names, ownership, order ids and limits per trader. It knows no HTTP. It also knows the refs of all commands (D59), the numbers that their senders gave them: a command that comes again with its ref gets the seq of the first one and does not reach the exchange |
| `refTable.ts` | Keeps only where each ref is, and the log says whether it is the same one (D80). The refs are read from the log at the start |
| `history.ts` | Has the newest lines of the log in memory, and reads older ones from the file and checks them again (D67) |
| `http.ts` | The calls. `GET /api/log` answers at once, or waits until `market.news()` resolves: at the next event, or when another trader joins, so that everybody sees how many there are |
| `replica.ts` | The client's side. It applies lines in order, skips those it has, and stops at a gap, a bad checksum or a different state hash. The web app and the tests use the same class |
| `sender.ts` | The sender's side of an order (D60). It sends a command with one ref, sends it again after a pause as long as nothing is known for sure, and decides what an answer means. It gets the network and the clock from its caller, so the tests give it a network that loses, repeats and delays |
| `config.ts` | Who may reach the server, from its arguments. A combination that makes no sense stops the start (D77) |
| `limits.ts` | Budgets, places and a queue, so that no client takes everything (D76) |
| `strictJson.ts` | Refuses a text that can be read in two ways |
| `startState.ts` | The state with which a page of an old market begins (D81) |
| `membership.ts` | The client's side of a name: a new token in time, and "sign out elsewhere" (D75) |
| `names.ts`, `passwords.ts` | Tokens, the pseudonyms that stand in the log in place of the names (D91), and passwords (D95) |
| `absent.ts`, `publicData.ts` | Cancel on disconnect (D94), and market data without a login (D96) |
| `watch.ts`, `metrics.ts` | What is measured, and the text format for it (D93, [monitoring.md](monitoring.md)). The engine does not know about it |
| `lock.ts`, `folder.ts` | Only one program per market (D64), and the directory if none is given |
| `house.ts` | The two traders of the server |

The limits and checks are explained together in [security.md](security.md).

One order, from the click to the other screens: `POST /api/orders`, checks, append to the log, `fsync`, engine, and then the answer, with every
event that the sender did not have yet. The same event wakes all waiting `GET /api/log` requests. Each browser applies it to its own copy and
asks again.

| Step | Cost | Why |
|---|---|---|
| An order | the engine's cost, plus one `fsync`, which `--durability group` lets several orders share | ids, owners and refs are map lookups |
| An order that comes again | O(1) | one lookup, and one line of the log is compared |
| Waking the clients | O(waiting clients) | one answer for each |
| A client that joins | O(events so far), or O(R + ranges of ids) with more than 20,000 events | it replays the log, or begins with a state (D81) |
| State hash for the clients | O(R + U) | after every `CHECK_EVERY`-th event at first, and less often the more ids there are, so its share stays the same (D68) |
| A snapshot | O(R + U) | whenever the log has grown by a quarter, so its share stays the same too (D69). Every order waits until it is written |

The server runs on one thread. Every command is handled from the check to the answer before the next one starts, so there is one order of events
without any locks.

## 11. Three machines

[cluster.md](cluster.md) is about the market on three machines: what is in `src/cluster`, how an order gets confirmed, and what an operator has
to do (D83 to D86).

Before that there was another design, which was modelled but never built: [three-machines.md](three-machines.md). It has one main, two helpers that
copy its log, and an operator who changes the main. `src/machines` is the model behind it (D61).

- `model.ts`: `next()` lists everything that can happen in a situation, and what it breaks. Every rule can be left out.
- `search.ts` goes through all situations, breadth first, so the first mistake it finds has a shortest story. It keeps every situation as a text,
  and for each one the number of the situation before it and which of its next steps it was. From that it makes the sentences of a story again.
- `cases.ts` has the bounds of the large searches, and for each rule the promise that breaks without it.

Time and memory are O(situations), and the number of situations grows very fast with every bound. That is why no single search has all kinds of
trouble in it at once.

## 12. Trade-offs and rejected alternatives

F is the number of fills produced by one incoming order. L, R and U are as in section 1.

### Matching

- **A sorted array of price levels, not a balanced tree.** Matching costs O(1) per fill, so one incoming order costs O(F). A cancel never scans
  the book. The price is O(L) in the worst case for adding or removing a level that is not the best. A tree would make that O(log L), at the
  cost of more code (D11).
- **A tick ladder as a second structure.** `new OrderBook({ kind: "ladder", lo, hi })` makes adding and removing a level O(1) inside its band.
  The price is memory for the whole band, and a band that has to be chosen up front. The sorted array stays the default (D45).
- **The trade price is always that of the resting order** (D7).
- **Order ids are never reused**, not even after a fill or a cancel (D8).
- **The tie-breaks of the auction are fixed in code**: maximum volume, then minimum surplus, then market pressure, then the price closest to the
  reference. So the uncross price never depends on the order of the input. The reference uncross has tie-break code of its own, so the two can
  disagree if one of them is wrong (D43).

### Engine and feeds

- **Result values, not exceptions.** Bad input becomes a `Rejected` output or a `Result` error. Exceptions are only for broken assumptions about
  the system, such as gaps in the sequence (D2, D13).
- **A pure `step` and an in-place one.** `step` copies the book, so it never mutates its input. `stepInPlace` skips the copy for the live path and
  for replay. A property test keeps them identical (D12).
- **Feeds by comparing the book before and after each event**, instead of deriving them from the outputs. That is simpler to trust and more work:
  for L2 each event takes two snapshots of the whole book and sorts the level prices, O(R + L log L). In the L3 feed, an order that lost its place
  is simply removed and then added (D16, D36).
- **FIFO lots, not average cost, for PnL.** With FIFO the realised PnL stays an integer number of ticks x lots, and the average entry an exact
  fraction. Average-cost accounting would make the PnL a fraction (D35).

### Storage

- **A checksum per log record.** A CRC-32 over the record's exact text catches every single changed character, and nearly all larger damage. So
  recovery can tell a damaged record from a write that was not finished (D38, D63).
- **The hashes of the log in a file next to it, not in every record.** The protection against a changed log is the same, and the format, the older
  logs and the other readers stay as they are (D97).
- **Refuse a damaged log instead of cutting it.** A market that asks before it starts is a nuisance. One that starts without some of its confirmed
  orders is worse (D63).
- **The lock that SQLite takes, not a native module.** Node has no function for a lock on a file, but its built-in SQLite uses one on every system
  (D64).
- **Stop on a failed `fsync`, don't retry.** After a failed `fsync` the data may already be gone, so a retry could report success for lost data
  (D39).
- **Snapshots plus replay for recovery.** A snapshot holds the canonical state and its hash, and recovery replays only the log after it (D40, D41).

### Tools

- **Mutation testing without the TypeScript checker.** TypeScript 7, the native compiler, has no JavaScript API for Stryker's checker. So mutants
  that would not compile are run, and killed at run time, instead of being filtered out first (D25).
