# Bug diary

Two kinds of entries, always labelled:
- **REAL** - a bug in the code, found by a test or by mutation testing: counterexample, root cause, fix,
  and the test that now covers it.
- **PLANTED** - a bug put in on purpose (on a throwaway branch that is never merged) to check that the
  tests catch it. Not a bug in the code. Each entry says what was changed, which tests caught it, the
  minimal command sequence (shrunk by fast-check), and the fix (= revert).

How to add an entry when a property fails:
1. Copy the "Minimal command sequence" and the `PROP_SEED=... PROP_PATH=...` line from the failure.
2. Reproduce: `PROP_SEED=<seed> PROP_PATH=<path> npm run test:prop`
3. Write: counterexample · root cause · fix · which test now covers it.

Property tests use a random seed per run, so which property shrinks first can differ between runs;
each planted entry lists every test that failed in the recorded run.

---

## B1 - REAL: log reader crashed on command type "toString"
- **Found by**: mutation testing. The mutant `typeof type !== "string"` -> `false` survived,
  and checking why showed the `in` test below.
- **Counterexample**: the log line `{"seq":1,"ts":0,"command":{"type":"toString","orderId":1}}`
  (also `"constructor"`, `"__proto__"`).
- **Root cause**: `parseCommand` checked `type in allowed`. `in` also finds inherited properties of
  `Object.prototype`, so `"toString"` passed the check and `allowed["toString"]` was a function;
  `fields.includes(...)` then threw a `TypeError`. The reader is supposed to return every bad line
  with its line number, never throw.
- **Fix**: `Object.hasOwn(allowed, type)` (src/log/eventLog.ts, `parseCommand`).
- **Covered by**: `test/log/eventLog.prop.test.ts` > "reports bad shapes, bad types and several fields
  at once (mutation-testing gaps)" (lines 10 and 11 of that log).

## B2 - REAL: a limit order that traded on arrival rested as "Resting" instead of "PartiallyFilled"
- **Found by**: a new invariant (V14), added because mutation testing showed the lifecycle
  state was not observable.
- **Counterexample** (shrunk by fast-check): `sell(#1, 95, 1, P2)`, `buy(#2, 95, 2, P1)` ->
  `#2 is Resting but should be PartiallyFilled` (book: `BID 95 | #2:1`).
- **Root cause**: `newOrder()` rested the unfilled part with `resting(remaining)`, forgetting the lots
  the order had just filled as a taker. Outputs, snapshots and the hash were right (they don't show the
  lifecycle state), but the internal state was wrong - and Amend uses it to rebuild an order's state.
- **Fix**: `resize(resting(cmd.qty), remaining, filled)` - the `filled` count comes from `sweep()`.
- **Covered by**: invariant V14 in `test/book/book.prop.test.ts` > "hold after every command" and "hold on fixed
  amend and self-match sequences...".

## P-a - PLANTED: cancel forgets to subtract from level.totalQty
- **Changed**: `src/book/orderBook.ts` `cancel()`: removed `node.level.totalQty -= done.cancelled;`.
- **Caught by**: `test/book/book.prop.test.ts` > "hold after every command" (invariant V7, internal structure).
  Only the invariant caught it: snapshots, outputs and the feed never read `totalQty`.
- **Minimal sequence**: `sell(#1, 99, 1)`, `sell(#2, 99, 1)`, `cancel(#1)` ->
  `Sell 99: totalQty 2 != sum 1`.
- **Fix**: revert.

## P-b - PLANTED: a partial fill moves the maker to the back of its queue
- **Changed**: `newOrder()`: after a partial fill, `removeNode(maker)` + `addResting(...)` instead of
  keeping the node in place.
- **Caught by**: `test/book/book.prop.test.ts` > "hold after every command" (FIFO + totalQty) and, in
  another run, > "gives identical outputs and snapshots after every command" (differential);
  `test/book/scenarios.test.ts` > "8. FIFO at the same price..." and "9. a partially filled maker keeps
  its place in the queue"; the sample-log checkpoint test; the canonical-state snapshot.
- **Minimal sequence**: `buy(#1, 100, 2)`, `buy(#2, 100, 1)`, `sell(#3, 95, 1)` ->
  `FIFO broken at bids 100: 2,1` (book shows `BID 100 | #2:1 #1:1`).
- **Fix**: revert.

## P-c - PLANTED: crossing check uses `<` instead of `<=` (and `>` instead of `>=`)
- **Changed**: `newOrder()` in the real book only: a limit taker crosses only if the maker price is
  strictly better than its limit (the shared `crosses()` was left alone so the reference stays right).
- **Caught by**: 28 tests, among them the differential property, the invariant property
  (`crossed book`), scenarios 3, 5, 6, 8, 9, 12, 14, 16, market/IOC 7, and the stories at the price boundary.
- **Minimal sequence**: `buy(#1, 96, 1)`, `sell(#2, 96, 1)` -> real: `[Accepted]`, reference:
  `[Accepted, Fill #1 <- #2 1@96]`.
- **Fix**: revert.

## P-d - PLANTED: removeNode leaves the id in byId
- **Changed**: `removeNode()`: removed `this.byId.delete(node.orderId);`.
- **Caught by**: 15 tests: differential, invariants (V8), clone, engine purity, replay, feed
  properties, scenario 14, and the sample-log checkpoint tests.
- **Minimal sequence**: `buy(#1, 95, 1)`, `cancel(#1)` -> `id map has #1 but it is not resting`;
  with one more `cancel(#1)` the stale node is unlinked again and the book throws
  `price level 95 missing from sorted prices`.
- **Fix**: revert.

## P-e - PLANTED: log reader accepts a line with a missing field
- **Changed**: `parseCommand()`: removed the "missing field(s)" check and let a v2 new order without
  `participant` fall back to `"legacy"`.
- **Caught by**: `test/log/logVersions.test.ts` > "v1 and v2 problems are reported with line numbers"
  and `test/log/eventLog.prop.test.ts` > "reports bad shapes, bad types and several fields at once
  (mutation-testing gaps)". No property caught it: the writer never produces a line with a missing
  field, so round-trip properties can't see reader leniency - only the hand-written bad-line tests can.
- **Minimal sequence**: the line
  `{"v":2,"seq":2,"ts":0,"command":{"type":"NewLimit","orderId":2,"side":"Buy","price":100,"qty":1}}`
  was accepted instead of `command: missing field(s): participant`.
- **Fix**: revert.

## P-f - PLANTED: feed skips the L2Update when a level is removed
- **Changed**: `diffLevels()` in `src/marketdata/feed.ts`: levels whose new total is 0 are not published.
- **Caught by**: `test/marketdata/feed.prop.test.ts` > "client L2 equals the engine book aggregated to
  L2 after every event", > "emits trades first, then L2 changes best -> worst", > "publish lists changed
  levels best -> worst even when the input order is mixed"; `test/stories/pipeline.stories.test.ts` > "P1...".
- **Minimal sequence**: `buy(#1, 95, 1)`, `cancel(#1)` -> client `{"bids":[[95,1]]}`, engine `{"bids":[]}`.
- **Fix**: revert.

## P-g - PLANTED: tick ladder keeps a stale best slot
- **Changed**: `TickLadder.delete()` in `src/book/levelIndex.ts`: after the best level empties, `bestIdx`
  is set to the emptied slot instead of the next occupied one.
- **Caught by**: the new level-index invariant (V15) in `test/book/ladder.prop.test.ts` > "identical
  outputs and snapshots after every command; invariants hold on the ladder book", and the unit tests
  in the same file.
- **Report**: `step 4 cancel(#1): Buy: index best undefined but best walked level 98`.
- **Fix**: revert.

All planted bugs were caught; no planted bug went unnoticed, so no new gap was logged here
(the gaps found by mutation testing are in `docs/mutation-notes.md`).
