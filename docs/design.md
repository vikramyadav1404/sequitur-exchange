# Design

## 1. Data structures and complexity

### Domain
- `Price`, `Qty`, `OrderId`, `SeqNo` are numbers at runtime but distinct types at compile time
  (branded with a `unique symbol`). The only way to make one is a validating constructor that
  returns a `Result`, so a float, zero or negative quantity can't get into the domain.
- `Command = NewLimit | NewMarket | NewIOC | Cancel`, `Output = Accepted | Rejected | Fill | Cancelled`.
  New-order commands carry a `participant` (D19); `Accepted` and `Rejected` carry the `orderId` of
  their command (D20). A resting order's lifecycle is a type: `Resting | PartiallyFilled` while it is
  in the book, `Filled | Cancelled` after; only the live states have transitions (D21).
  Every switch over them ends in `assertNever`, so adding a variant breaks the build at every
  place that must handle it.

### Reference book (`src/reference/referenceBook.ts`)
One array of resting orders, each with an arrival counter. To match, it filters the opposite side
and sorts it by (price, arrival) every time. Cost per match is O(R log R) — deliberately naive,
because its job is to be obviously right.

### Real book (`src/book/orderBook.ts`)
```
side (bids or asks)
 ├─ prices: Price[]           sorted, BEST PRICE LAST  (bids ascending, asks descending)
 └─ levels: Map<Price, Level>
       Level { price, head, tail, totalQty }
          head <-> node <-> node <-> tail     doubly linked FIFO (head = oldest)
book
 ├─ byId: Map<OrderId, node>  (node knows its level)
 └─ usedIds: Set<OrderId>     every id ever accepted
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
| Snapshot | O(R) | walk every level |

Why an array and not a balanced tree: far less code, easy to check, and activity concentrates
near the best price, where matching and removing the best level are O(1). The tree would only win for many new/emptied
levels far from the touch.

### Price-level index (`src/book/levelIndex.ts`, D45)

The book talks to its levels only through `LevelIndex` (`get`, `add`, `delete`, `best`, `walk`, `size`),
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
2. **Pure core**: `src/book`, `src/engine`, `src/reference` use no clock, no randomness and no I/O
   (a test scans these folders for `Date.now`, `Math.random`, `node:` imports, `process.`).
   Time (`ts`) is injected by the sequencer and stored in the log, but matching never reads it.
3. **No hidden ordering**: matching order depends only on price and arrival; maps are only used
   for lookup, never iterated to decide anything that reaches the output or the hash.
4. **Integers only**: no floating-point rounding can differ between runs or machines.

What would break if someone added `Date.now()` to the engine: a live run and a replay would read
different times, so any decision based on it would differ, the state hashes would diverge, and
the replay property test (and the purity scan) would fail.

## 3. Replay and hashing

- Canonical state: `{"lastSeq":N,"bids":[[price,[[id,qty,participant],...]],...],"asks":[...],"usedIds":[...]}`
  (hash format v2, D23; the v1 form had no participant)
  — arrays only, fixed key order, bids/asks best → worst, orders FIFO, used ids sorted.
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
  total changed is published. Trades come first (fill order), then L2 updates, bids best → worst,
  then asks best → worst. No order ids are published.
- The client keeps its own price → qty maps, built from the feed only. If a message's `seq` is not
  `lastSeq + 1` (lost or duplicated), it reports the gap and goes stale.
- Property: after every event, the client's L2 book equals the engine's book aggregated to L2.
