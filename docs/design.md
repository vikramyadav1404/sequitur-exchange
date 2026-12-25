# Design

## 1. Data structures and complexity

### Domain
- `Price`, `Qty`, `OrderId`, `SeqNo` are numbers at runtime (`ParticipantId` is a validated string) but distinct types at compile time
  (branded with a `unique symbol`). The only way to make one is a validating constructor that
  returns a `Result`, so a float, zero or negative quantity can't get into the domain.
- `Command = NewLimit (optionally postOnly) | NewMarket | NewIOC | NewFOK | Cancel | Amend`, and the
  engine also takes the control commands `ConfigSet` (risk config), `PhaseChange`, `Halt`, `Resume` and
  `OperatorCancel`, a participant's `CancelAll` (D88), `Disable` and `Enable` (D92).
  `Output = Accepted | Rejected | Fill | Cancelled | Amended | Reduced | PhaseChanged |
  PhaseChangeRejected | Uncrossed | Halted | Resumed | AllCancelled | CancelAllRejected`.
  New-order commands carry a `participant` (D19); `Accepted` and `Rejected` carry the `orderId` of
  their command (D20). A resting order's lifecycle is a type: `Resting | PartiallyFilled` while it is
  in the book, `Filled | Cancelled` after; only the live states have transitions (D21).
  Every switch over them ends in `assertNever`, so adding a variant breaks the build at every
  place that must handle it.

### Reference book (`src/reference/referenceBook.ts`)
One array of resting orders, each with an arrival counter. To match, it filters the opposite side
and sorts it by (price, arrival) every time. Cost per match is O(R log R) - deliberately naive,
because its job is to be obviously right.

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
L = price levels on one side, R = resting orders, U = order ids accepted so far.

| Operation | Cost | Why |
|---|---|---|
| Best level | O(1) | last element of `prices` |
| Fill against best maker | O(1) | head of the best level's list |
| Remove emptied best level | O(1) | `prices.pop()` |
| Add to existing level | O(1) | map lookup + append at tail |
| Add at a new price | O(log L) + O(L) | binary search + array insert (O(log L) if it becomes the new best: the binary search still runs) |
| Cancel | never scans the book | `byId` lookup + unlink; removing a non-best empty level is O(L) (binary search + array shift; O(1) inside a tick ladder's band) |
| Mass cancel for one participant | O(k log k) + O(L) | his k orders, sorted by price; all levels that became empty go in one pass over the prices of each side (D89) |
| Open quantity of one participant, for his position limit | O(k) | his own list (D89) |
| Mass cancel for everybody, snapshot | O(R) | walk every level |

Why an array and not a balanced tree: far less code, easy to check, and activity concentrates
near the best price, where matching and removing the best level are O(1). The tree would only win for many new/emptied
levels far from the touch.

### Price-level index (`src/book/levelIndex.ts`, D45)

The book talks to its levels only through `LevelIndex` (`get`, `add`, `delete`, `deleteAll`, `best`, `walk`, `size`),
so the structure can be swapped. `SortedLevels` is the array above (default). `TickLadder` is an
array of slots indexed by `price - lo` over a band chosen at construction, plus the index of the best
occupied slot; prices outside the band live in a `SortedLevels` overflow.

| Operation (tick ladder, price inside the band) | Cost | Why |
|---|---|---|
| Find / add / remove a level | O(1) | slot index = price - lo |
| Best level | O(1) | tracked best slot (overflow above the band checked first) |
| Remove the best level | O(gap) | scan slots towards worse prices to the next occupied one |
| Memory | O(hi - lo) | one slot per tick in the band, used or not |

`test/book/ladder.prop.test.ts` checks that both structures give identical outputs, snapshots and
engine state hashes, and every BOOKS-driven test also runs on a ladder with a narrow band (98..102)
so the overflow path is exercised too.

## 2. Determinism argument

Same log in => same state out, because:
1. **Total order**: the sequencer gives every command a unique, gap-free `seq` before it is
   processed, and writes it to the log first. The engine refuses any event that is not
   `lastSeq + 1`, so there is exactly one order of processing.
2. **Pure core**: `src/book`, `src/engine`, `src/reference`, `src/risk`, `src/projection` use no
   clock, no randomness and no I/O
   (a test scans these folders for `Date.now`, `Math.random`, `node:` imports, `process.`).
   Time (`ts`) is injected by the sequencer and stored in the log, but matching never reads it.
3. **No hidden ordering**: matching order depends only on price and arrival; maps are only used
   for lookup, never iterated to decide anything that reaches the output or the hash.
4. **Integers only**: no floating-point rounding can differ between runs or machines.

What would break if someone added `Date.now()` to the engine: a live run and a replay would read
different times, so any decision based on it would differ, the state hashes would diverge, and
the replay property test (and the purity scan) would fail.

## 3. Replay and hashing

- Canonical state (hash format v7, D92):
  `{"lastSeq":N,"bids":[[price,[[id,qty,participant],...]],...],"asks":[...],"usedIds":[...],"risk":{...},"phase":[...]}`
  - arrays only, fixed key order, bids/asks best -> worst, orders FIFO, used ids sorted, a resting
  post-only order marked. From the first amend on that names a whole order there is also `"filled":[[id,lots],...]`:
  then what an order has filled decides about later events. Without such an amend the text is the one of format v4.
  As long as the market is halted there is `"halted":N` behind that, the event that has halted it (v6), and as long as somebody is disabled `"disabled":[[participant,N],...]` is the last key (v7). Without
  them the text is the one of format v5.
  The exact form is the contract comment at the top of `src/replay/replay.ts`.
  Each time state was added (participant v2 D23, risk v3 D34, phase v4 D44) the old checkpoint file
  was kept as `examples/sample.checkpoints.vN.ndjson` and the current one regenerated with the CLI. Formats v5
  and v6 changed no hash of an older log, so there was nothing to keep.
- What is not state, so not hashed: the log format version, the durability policy, the price-level
  structure (sorted array or tick ladder), timestamps.
- `stateHash = SHA-256(canonical)` (hex), via `node:crypto`.
- Checkpoint `{ seq, stateHash }` after every event whose seq is divisible by N.
- `replay(log, { until })` rebuilds from an empty state; `--until` gives a time-travel view.
- `--verify` compares saved checkpoints with a fresh replay and reports the first mismatch, so
  you can find *where* two runs diverged, not just *that* they did.
- Live vs replay: the live run uses the same `stepInPlace` as replay; a property test runs
  generated commands live, writes the log, replays it several times, and requires the same final
  hash and the same checkpoints every time.

## 4. Market-data feed

- Messages: `Trade { seq, eventSeq, price, qty, aggressorSide }` and
  `L2Update { seq, eventSeq, side, price, newTotalQty }` (0 = level removed).
- `seq` is the feed's own gap-free counter; `eventSeq` links back to the engine event. A separate
  counter is needed because many events (rejects, unknown cancels) publish nothing.
- L2 updates come from diffing the aggregated book before and after each event: every level whose
  total changed is published. Trades come first (fill order), then L2 updates, bids best -> worst,
  then asks best -> worst. No order ids are published.
- The client keeps its own price -> qty maps, built from the feed only. If a message's `seq` is not
  `lastSeq + 1` (lost or duplicated), it reports the gap and goes stale.
- Property: after every event, the client's L2 book equals the engine's book aggregated to L2.
- During the closing auction the L2 feed also publishes `Indicative { price, volume, imbalance,
  imbalanceSide }` after every event: what the uncross would do right now.
- Real data (`src/adapters`, D52): LOBSTER rows become the same L3 messages, and the client's best levels are
  compared with the published book after every row. Quantity whose orders the file never showed is kept as one
  unknown order per level (D53).
- L3 feed (`src/marketdata/l3.ts`, D36): `OrderAdded`, `OrderReduced`, `OrderRemoved`, `Trade` (with
  the maker id), from a before/after diff by order id. An order that lost its place is Removed then
  Added, so the client's FIFO order matches the engine's. No participant is published.

## 5. Engine pipeline

`stepInPlace(state, event)`:
1. `event.seq` must be `lastSeq + 1`, else `SequenceError` (D13).
2. In the random-close stage, if this event reaches the seeded close, the auction uncrosses first
   and the phase becomes Closed; the event is then handled as Closed (D42). In a halted market it waits (D88).
3. Control commands: `ConfigSet` replaces the risk config (D33); `PhaseChange` follows a fixed
   transition table and is rejected otherwise (D42); `Halt` and `Resume` set and end the halt, a flag that lies on
   top of the phase; `OperatorCancel` takes orders out of the book in every phase (D88); `Disable` does that, too, and puts the participant on
   the list of those who get no order in (D92).
4. Order commands. In a halted market only cancels go on to the next line, everything else is rejected (D88), and so is every new order of somebody who is disabled (D92). By phase: Continuous -> risk gate (D32), then the book; PreOpen / Closed -> only
   cancels; ClosingAuction -> the auction rules (orders rest without matching, D43).
5. After the book: the risk state takes the fills (positions, last trade price).

The book itself knows nothing about risk or phases (a test checks `src/book` and `src/reference`
never mention the risk gate). Order-level rules live in the book: FOK checks before changing
anything (D27); post-only rejects instead of crossing (D28); amend keeps the queue place only for
the same price and not more left (D29), and its quantity is the whole order with what it has filled
(D87); self-match prevention by participant, four modes (D30).

## 6. Closing auction

Modelled on HKEX's closing auction session (D42, D43). Phase state:
`ClosingAuction { stage: Input | NoCancel{lo,hi} | RandomClose{lo,hi,closeAt}, referencePrice, band, atAuction[] }`.
- Input: at-auction (market) orders wait in `atAuction`; limit orders inside the band rest in the
  book without matching (`auctionRest`), so the book may be crossed until the uncross.
- NoCancel / RandomClose: no cancels or amends; new limits only between the lowest ask and the
  highest bid recorded when Input ended.
- Random close: `closeAt = changeSeq + 1 + (mulberry32(seed) mod window)`; the seed is in the log,
  so replay closes at the same event.
- Uncross (`src/auction/uncross.ts`): candidates are every limit price plus the reference price;
  pick maximum volume, then minimum |surplus|, then market pressure, then the price closest to the
  reference. At-auction orders fill first, then limits by price and FIFO; every fill is at the one
  price; unfilled at-auction orders are cancelled.
- Reference: `src/reference/referenceAuction.ts` counts demand and supply at every candidate by
  scanning every order and has its own tie-break code.

## 7. Durability and recovery

- `FileSystem` interface (D37): `nodeFs` (real disk, the only importer of `node:fs`) and
  `MemoryFileSystem` (tests and the web app). The memory one models a crash: file bytes survive
  only up to the last fsync of the file, names only after an fsync of the directory.
- Log v3 (D38): each NDJSON record carries a CRC-32 of its exact text.
- `DurableExchange`: append to the log, fsync per the policy (`per-event`, `batch:N`, `none`, D39),
  then apply; every N events write a snapshot (temp -> fsync -> rename -> fsync dir, D40), or with `snapshotGrowth` only a
  mark until the log has grown by that share (D69). A large snapshot is written in lines (`largeSnapshot.ts`). A failed
  fsync stops the exchange.
- Nothing that opens a log has all of it in memory (D66): `logFile.ts` reads it in pieces and cuts them at newlines, `LogScan`
  checks one line after the other, and the engine follows.
- `recover(dir)` (D41, D63): find the longest valid log prefix and look at what is behind it (`logEnd.ts`). A write that a crash
  has cut short is copied to `log.cut-<seq>` and cut off. Anything else is damage, and so is a snapshot ahead of the log: recovery
  throws `DamagedLogError` and changes no file, unless it is called with `acceptLoss`. The newest snapshot that verifies
  and belongs to this log saves the engine the events before it. Fault-injection properties check that the result is always the state after some
  log prefix, with its hash. A record with the right checksum that this version can't read is not cut: recovery throws
  and changes no file (D59).
- A restart keeps the promises too (D49): any error stops the exchange until it is reopened; recovery
  fsyncs the log and the directory before the exchange goes on; after an accepted loss a snapshot beyond the valid log is
  renamed to `<name>.stale`, because the log goes on along another history. `owners` and `filled` in a
  snapshot have their own hash (D50), and `log` is a checksum over the log up to the snapshot (D63).
- One program per market (D64): `lockFile.ts` holds a kernel lock on `market.lock`, through an SQLite transaction that is never
  finished. `FileLogWriter` knows how long the log is and writes only to a file of exactly this length.
- What all of this takes for granted about disks and systems, and what to do with a damaged market: [storage.md](storage.md).

## 8. Positions and PnL

`src/projection/positions.ts` (D35) folds events and outputs into position, average entry and
realised PnL per participant using FIFO lots. Average entry is an exact fraction; realised PnL is an
integer. It reads only the log and the replay outputs, so it can be rebuilt at any time; a property
checks it agrees with the risk gate's own position count.

## 9. Simulation

`src/sim` (D48) runs `DurableExchange` on a simulated disk under a seeded mix of commands and faults.
- `rand.ts`, `commands.ts`, `plan.ts`: seed -> `SimPlan` (durability policy, snapshot interval, list of
  `SimStep`). The plan is complete before the run starts, and any part of it is a valid plan.
- `simFs.ts`: `MemoryFileSystem` plus "fail the n-th fsync from now".
- `simulator.ts`: `simulate(plan, trace)` takes the steps one by one. It keeps the oracle's state, the text
  of every record that should be in the log, and how many events may not be lost
  (`survivesPowerCut()`: per-event all, batch:N all but the last N-1, none up to the last snapshot or
  restart). Every restart
  compares the recovered state, the log file and the number of recovered events with these. The first
  difference ends the run and is returned as `{ step, reason }`.
- `shrink.ts`: drops runs of steps, half of them first, then smaller ones, until no single step can be
  dropped any more.

Why the oracle can be trusted: it never asks recovery what should have survived. It compares the log file
with the records it caused, character by character, and it replays them from the start, without snapshots.
The same engine code runs on both sides, so an engine bug would not show here; that is what the reference
book and the other properties are for.

## 10. Live server

`src/server` (D58) puts one `DurableExchange` behind HTTP.
- `market.ts`: names, ownership, order ids, limits per trader. It knows no HTTP. `history.ts` has the
  newest lines of the log in memory and reads older ones from the file, checked again (D67).
  It also knows the refs of all commands (D59): the numbers that their senders gave them. A command that comes again with
  its ref gets the seq of the first one and does not get to the exchange. The refs are read from the log at the start. `refTable.ts` keeps
  only where they are, and the log says if it is the same one (D80).
- `http.ts`: the calls. `GET /api/log` answers at once or waits until `market.news()` resolves: at the next event, or when
  another trader comes, so that everybody sees how many there are.
- `replica.ts`: the client's side. Applies lines in order, skips the ones it has, and stops at a gap, a bad checksum or a
  state hash that differs. The web app and the tests use the same class.
- `sender.ts`: the sender's side of an order (D60). Sends a command with one ref, again after a pause as long as nothing is
  known for sure, and decides what an answer means. It gets the network and the clock from its caller, so the tests give it
  a network that loses, repeats and delays.
- `config.ts`: who may reach the server, from its arguments; what makes no sense stops the start (D77). `limits.ts`: budgets, places and a queue, so that
  no client takes everything (D76). `strictJson.ts`: a text that can be read in two ways is refused. [security.md](security.md) has all of it together.
- `startState.ts`: the state that a page of an old market begins with (D81).
- `membership.ts`: the client's side of a name: a new token in time, and "sign out elsewhere" (D75).
- `watch.ts` and `metrics.ts`: what is measured, and the text format for it (D93, [monitoring.md](monitoring.md)). The engine does not know of it.
- `names.ts`: tokens, and the pseudonyms that stand in the log in place of the names (D91). `lock.ts`: only one program per market (D64). `folder.ts`: the directory if none is given. `house.ts`: the
  two traders of the server.

One order, from click to the other screens: `POST /api/orders` -> checks -> append to the log -> fsync -> engine -> the
answer, with every event that the sender did not have yet. The same event wakes all waiting `GET /api/log` requests; each
browser applies it to its own copy and asks again.

| Step | Cost | Why |
|---|---|---|
| An order | the engine's cost, plus one fsync | ids, owners and refs are map lookups |
| An order that comes again | O(1) | one lookup, and one line of the log is compared |
| Waking the clients | O(waiting clients) | one answer for each |
| A client that joins | O(events so far), or O(R + ranges of ids) with more than 20,000 events | it replays the log, or begins with a state (D81) |
| State hash for the clients | O(R + U) | after every `CHECK_EVERY`-th event at first, less often the more ids there are, so its share stays the same (D68) |
| A snapshot | O(R + U) | whenever the log has grown by a quarter, so its share stays the same, too (D69). Until it is written every order waits |

The server runs on one thread, and every command is handled from the check to the answer before the next one starts, so
there is one order of events without any locks.

## 11. Three machines

[cluster.md](cluster.md) is about the market on three machines: what is in `src/cluster`, how an order gets confirmed, and what an
operator has to do (D83 to D86).

Before that there was a design, which was only modelled and not built in this way: [three-machines.md](three-machines.md). It has one
main, two helpers that copy its log, and an operator who changes the main. `src/machines` is the model behind it (D61).
- `model.ts`: `next()` lists everything that can happen in a situation, and what it breaks. Every rule can be left out.
- `search.ts`: goes through all situations, breadth first, so the first mistake that it finds has a shortest story. It keeps
  every situation as a text, for each one the number of the situation before it, and which of its next steps it was. The
  sentences of a story are made again from that.
- `cases.ts`: the bounds of the large searches, and for each rule the promise that breaks without it.

Time and memory are O(situations), and their number grows very fast with every bound. So no search has all kinds of trouble in
it at once.
