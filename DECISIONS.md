# Decisions

## D1 - Integer ticks and lots, no floats
Prices are stored as integer ticks and quantities as integer lots.
- Floats can't represent many decimal prices exactly (0.1 + 0.2 !== 0.3). Two orders at
  "the same" price could compare as different, and a level could fail to match or merge.
- Integer comparison and addition are exact, so "do these prices cross?" and
  "submitted = filled + resting + cancelled" are always exactly true or false.
- Deterministic replay hashes the state. Exact integers keep the hash stable.
- Constructors use `Number.isSafeInteger`, so values above 2^53 - 1 are rejected too.

## D2 - Result instead of exceptions
Constructors return `Result<T, string>` = `{ ok: true, value } | { ok: false, error }`.
- The failure case is part of the return type, so the compiler forces the caller to check
  `ok` before reading `value` (proved in `test/domain/types.typetest.ts`).
- Bad input (qty 0, price -5) is an expected situation in an exchange, not a crash. It
  should become a `Rejected` output, not an exception.
- No hidden control flow: the pure engine can't be interrupted halfway by a throw.
- `assertNever` still throws, because reaching it means a bug, not bad input.

## D3 - Branding with a `unique symbol`
`Brand<T, B> = T & { readonly [brand]: B }` where `brand` is a declared `unique symbol`.
At runtime a Price is a plain number (zero cost). At compile time a raw number, or a value
of another brand, can't be used as a Price. The only way to get one is the validating
constructor (or an explicit `as` cast, which code review should treat as a red flag).

## D4 - SeqNo allows 0
Price, Qty and OrderId must be > 0. SeqNo must be >= 0, so the engine can start with
`lastSeq = 0` ("nothing processed yet") and the first event is seq 1. This keeps
the engine's `lastSeq: SeqNo` type without a special "null" case.

## D5 - `type` as the discriminant field
All unions (Command, Output, feed messages) use `type: "..."`, so every
switch looks the same: `switch (x.type) { ... default: return assertNever(x); }`.

## D6 - Priority: best price first, then earliest arrival
Both books pick the maker with the best price (highest bid / lowest ask); ties go to the order that
arrived first (FIFO). A partially filled maker keeps its original place in the queue.
The reference book does this literally: filter the opposite side, sort by (price, arrival), take the first.

## D7 - Trades happen at the maker's price
The resting order's price was public; the incoming order just accepted it. A buy at 105 against a
resting sell at 100 trades at 100, so any price improvement goes to the taker.

## D8 - An orderId can never be reused
Once an id is accepted (limit, market or IOC), it is "burned" forever, even after a fill or cancel.
Otherwise a late `Cancel 7` meant for an old order could cancel a new order #7, and the log and
feed would mention two different orders with the same id. Cancel of an id that is not resting
(never seen, fully filled or already cancelled) is Rejected with "unknown orderId".

## D9 - Output order and shared reject reasons
- New order: `[Accepted, Fill..., Cancelled?]` - Fills in match order; a final Cancelled only for
  the unfilled part of a Market/IOC order (D10).
- Duplicate id: `[Rejected("duplicate orderId")]`, nothing else happens.
- Cancel: `[Cancelled { remainingQty }]` or `[Rejected("unknown orderId")]`.
Reject strings live in `RejectReason` (types.ts) so both books return byte-identical outputs.

## D10 - Market and IOC never rest
Both are Accepted, match as far as they can (market: any price; IOC: up to its limit), and any
unfilled quantity is reported as `Cancelled` in the same output list. A market order on an empty
book is therefore `[Accepted, Cancelled(full qty)]`. They burn their id like any order (D8).

## D11 - Real book structure: sorted price array + hash map + linked lists
Per side: `prices` (sorted array, BEST PRICE LAST) + `Map price -> Level`. Per level: a doubly
linked FIFO list. Per book: `Map orderId -> node`.
Chosen over a balanced tree because it is much less code and easy to check, and real books have
few levels near the best price, where almost all activity happens. Best level is the last array
element, so matching and removing an emptied best level are O(1).
Complexity (L = price levels on one side, R = resting orders, U = order ids accepted so far):
| Operation | Cost |
|---|---|
| Add order to an existing level | O(1): map lookup + append at tail |
| Add order at a new price | O(log L) binary search + O(L) array insert (O(log L) if it is the new best: the binary search still runs) |
| Cancel | never scans the book: id lookup + unlink + map delete; if its level empties, removing it is O(1) for the best level, and removing a non-best empty level is O(L) (binary search + array shift) |
| Match, per fill | O(1): best level = last element, maker = head of its list |
| Mass cancel | for one participant with k orders O(k log k) and once along the prices of each side, for everybody O(R): D89 |
| Snapshot | O(R) |
Rejected alternative: balanced tree / skip list - O(log L) for new and emptied levels, but more
code and more places for bugs. Can be swapped in later behind the same Book interface.

## D12 - Pure `step` copies; `stepInPlace` is for the hot path
`step(state, event)` never mutates its input: it clones the book first (O(U + R + L^2) per event). Used only in tests; live and replay use `stepInPlace`.
`stepInPlace` takes ownership of the state and skips the copy; the live exchange and replay use it.
A property test checks both give identical outputs and hashes on every generated sequence.

## D13 - Sequence errors throw
An event whose seq is not lastSeq + 1 means a lost or duplicated event - a system fault, not bad
user input - so the engine throws `SequenceError` instead of returning Rejected (consistent with D2:
bad input -> Result/Rejected, broken system -> throw).

## D14 - Log: append-only NDJSON with a strict reader
One JSON object per line, keys always in the same order, so the same events give the same bytes.
The reader rebuilds every line through the validating constructors and rejects unknown/missing
fields, with the line number. `ts` comes from the injected clock and is never used for matching.
Limitation: lines are written with appendFileSync and no fsync, so a power cut could lose the tail.

## D15 - State hash covers book + lastSeq + used ids
Used ids are part of the state because they change future results (duplicate rejects). Timestamps
are not (they don't affect matching). Canonical form uses arrays in a fixed order, never object
iteration order. Checkpoints are taken after every event whose seq is divisible by N.

## D16 - Feed: own gap-free seq, L2 from before/after diff
Each feed message has its own `seq` (1, 2, 3, ...) plus the `eventSeq` that caused it. Using the
event seq alone would not work for gap detection: many events (rejects) publish nothing.
L2 updates are computed by aggregating the book before and after each event and emitting every
level whose total changed - simple and obviously correct, O(R + L log L) per event. The public feed has
no order ids. A client that sees a gap goes stale and refuses further messages until it resyncs.

## D17 - Test design notes
- Generators build abstract ops (limit, market, IOC, cancel of an earlier id, unknown cancel,
  duplicate id) and turn them into commands, so shrinking still gives meaningful sequences.
- Prices are kept in a narrow range so orders actually cross.
- Generators set `size: "max"`: fast-check otherwise keeps arrays at about 10 elements whatever `maxLength`
  says (BUG_DIARY T1). `test/gen/commands.test.ts` checks that long sequences and deep books really occur.
- FIFO invariant uses the fact that the generator issues increasing ids.
- `PROP_RUNS` sets the number of cases; `PROP_SEED` + `PROP_PATH` replay one exact failure.

## D18 - CLIs run from compiled JS
`npm run replay|feed|simulate` builds with tsc and runs `node dist/cli/...`, so no extra
dev dependency (like tsx) is needed. Randomness and time for the sample workload stay outside the
pure core: the seeded PRNG is in src/cli/simulate.ts, and FakeClock is defined in
src/sequencer/sequencer.ts and created by simulate.ts.

## D19 - Participant is a branded, validated string
Every new-order command carries `participant: ParticipantId`. It is a string, not a number: the web
demo already names traders, and a readable name in logs and snapshots is easier to debug.
Rule (`participantId()`): 1-32 characters from letters, digits, space, `_`, `.`, `-`, with no space
at either end. A resting order keeps the participant of the command that created it; `Cancel` has
no participant: the engine lets anyone cancel any id. (The live server checks the owner, D58.)
Needed for self-match prevention, risk limits and positions (later decisions).

## D20 - Accepted and Rejected carry the orderId
`Accepted { orderId }` and `Rejected { orderId, reason }`. For a Cancel, the id is the one it tried
to cancel. Without it, a consumer that only sees outputs can't tell which order an accept or reject
belongs to (open question from the first version, now closed).

## D21 - Order lifecycle as types
`src/book/lifecycle.ts`: `LiveState = Resting | PartiallyFilled`, `FinishedState = Filled | Cancelled`.
`fill()` and `cancel()` only take a `LiveState`, and a real-book node can only hold a `LiveState`,
so "cancel a finished order" and "a filled order still linked in the book" do not type-check
(`test/book/lifecycle.typetest.ts`). Finished orders are not stored at all (only their burned id,
D8). The external `Book` interface is unchanged apart from D19/D20.

## D22 - Log format v2, v1 still readable
Every record the writer produces is `{"v":2,"seq","ts","command":{...,"participant",...}}`.
The reader accepts both versions per line:
- v1 (no `v` key): new orders must NOT have `participant`; they get the fixed participant `"legacy"`.
- v2: new orders MUST have a valid `participant`.
- Any other `v`, an explicit `"v":1`, or a missing field is rejected with its line number.
`examples/sample.ndjson` stays a v1 file and is tested to load and replay.

## D23 - State hash format v2 includes the participant; checkpoint files are versioned
Resting orders are hashed as `[id, qty, participant]`: the owner of an order changes future behaviour
(self-match prevention, positions), so it is state. This changes every hash, so:
- the old file is kept as `examples/sample.checkpoints.v1.ndjson` (hashes of the v1 hash format),
- `examples/sample.checkpoints.ndjson` was regenerated with the CLI:
  `npm run replay -- examples/sample.ndjson --every 25 --checkpoints-out examples/sample.checkpoints.ndjson`,
- a test replays the v1 log and checks the regenerated checkpoints.
Any later change to the hash format follows the same rule: rename the current file to the next free
`.vN.` name, regenerate with the CLI, record it here.

## D24 - Expect-style stories and a checked SPEC.md
- `test/support/story.ts` prints, after each command, the command, one line per output and the
  rendered book; pipeline stories also print feed messages and a 12-char hash prefix. Inline
  snapshots hold the story, so a reviewer reads behaviour, not assertions. Participant is printed
  only when it is not the default `P1`, to keep stories short.
- Book stories run on both books with one shared snapshot (the books must tell the same story).
- `SPEC.md` lists every rule and invariant with the test that checks it; `test/spec.test.ts` fails if
  a link is missing or broken, or if an invariant label in `test/support/invariants.ts` is not listed.

## D25 - Mutation testing with Stryker, without the TypeScript checker
`npm run test:mutation` runs Stryker 10.2.0 with the Vitest runner (`perTest` coverage). It mutates
`src/book`, `src/engine`, `src/log`, `src/replay`, `src/marketdata`; never `src/reference` (the oracle).
New core code was added to the list as it was written: `src/risk`, `src/projection`,
`src/storage` (not `nodeFs.ts`, the thin `node:fs` adapter), `src/exchange/durableExchange.ts`,
`src/auction`, `src/sim`, `src/adapters`. CLIs, the benchmark workload and the web app are not mutated.
- The Vitest runner works with Vitest 5 (its peer range is `vitest >= 2`).
- No `@stryker-mutator/typescript-checker`: TypeScript 7 (the native compiler) has no JS compiler API
  (`createProgram`/`createSolutionBuilder` are undefined), which the checker needs. Without it, mutants
  that don't compile are simply killed at run time.
- It is too slow for every push, so it runs in a separate, manually started workflow
  (`.github/workflows/mutation.yml`), not in `ci.yml`.
- Every surviving mutant is either killed by a new test or explained as equivalent in
  `docs/mutation-notes.md`; counts are in `reports/mutation-summary.md`, never as a headline in README.

## D26 - Bug diary records REAL and PLANTED bugs, clearly labelled
Planted bugs (put in on a throwaway branch, never merged) show that the tests catch the kinds of bugs
a matching engine typically has. They are labelled PLANTED so nobody mistakes them for bugs found in
the wild. A planted bug that is not caught counts as a real finding (a missing test).

## D27 - Fill-or-kill is a new command, checked before the book changes
`NewFOK { orderId, participant, side, price, qty }`. It fills its whole qty at prices up to `price`,
or nothing at all. Before any mutation, the real book walks levels from the best one and adds up
`totalQty` until it has enough or reaches a level outside the limit (`hasAtLeast`), so a killed FOK
reads only the levels it needs and changes nothing. Outputs:
- enough: `[Accepted, Fill...]` (never a Cancelled, since everything filled);
- not enough: `[Accepted, Cancelled(full qty)]`, no Fill, book unchanged.
Its id is burned like any accepted order (D8). The reference book adds up every crossing order on the
other side, which is obviously right.

## D28 - Post-only is a flag on NewLimit
`NewLimit.postOnly?: true` (a flag, not a new command: a post-only order IS a limit order once it rests,
and it can be cancelled/amended like one). If its price would cross the best opposite price on
arrival, it is `Rejected("post-only would cross")`; otherwise it rests normally. A rejected post-only
does NOT burn its id: only `Accepted` burns an id (D8), and nothing happened for that order.
Log: `"postOnly":true` is written only when set (older v2 lines keep their bytes); the reader rejects
any other value, and the field in v1 records or on other commands.

## D29 - Amend: rules for qty, price, priority and post-only
`Amend { orderId, newPrice?, newQty? }` changes a resting order (at least one field).
- `newQty` is the new **remaining** qty and must be > 0 (to remove an order, Cancel it). Defining it as
  "remaining" avoids a race with fills: the sender says what should be left, not a total that may
  already be partly filled. (It is the other way round. D87 has another field in its place, and only
  older logs still have this one.)
- Same price and `newQty <= remaining`: changed in place, **keeps its queue place** (nobody behind it
  is hurt). A price change or a qty increase: it **loses priority** and arrives again at the tail of
  its (new) level - otherwise a trader could jump the queue by growing an old order.
- The order **keeps its orderId** (its fills, log lines and the user's view stay attached to one id;
  ids are never reused anyway, D8).
- If the new price crosses, the amended order **trades first as a taker** (at maker prices, D7), then
  rests the rest. Its STP mode is the default (D30). Output: `[Amended {orderId, side, price, qty}, ...]`
  with the new price and qty before matching; the side lets the feed name the aggressor.
- Unknown, filled or cancelled id: `Rejected("unknown orderId")`.
- A post-only order **stays post-only** while it rests: an amend that would make it cross is
  `Rejected("post-only would cross")` and the order is unchanged. So `RestingOrder.postOnly` is state:
  it is in the snapshot and the hash (`[id, qty, participant, "postOnly"]`, only when set, so the
  sample log's hashes don't change).

## D30 - Self-match prevention (STP)
New orders may carry `stp?: "CancelResting" | "CancelAggressing" | "CancelBoth" | "DecrementAndCancel"`.
Absent = **CancelResting** (modelled on CME's default). When the next maker in priority order has the
taker's participant, the mode applies instead of a trade:
- CancelResting: the maker is cancelled; the taker keeps walking the book.
- CancelAggressing: the taker's open qty is cancelled (it never rests); the maker stays.
- CancelBoth: the maker, then the taker, are cancelled.
- DecrementAndCancel: both lose the smaller qty; the one that reaches 0 is cancelled; a maker that
  stays keeps its place (`Reduced` output); a taker that stays walks on.
STP cancels carry `selfMatch: true`; `Reduced { orderId, by, remainingQty }` is the new output.
FOK (D27): own orders never count toward "can it fill"; under CancelResting it walks past them,
under any other mode meeting one first would cut the FOK short, so it is killed and changes nothing.
**Legacy orders never self-match**: orders of the participant `"legacy"` (read from v1 logs, D22) are
exempt. They predate participants, so two of them are not known to be the same trader, and an old
log must replay to the trades it always had (the sample checkpoints are unchanged). The web login
does not accept the name "legacy".

## D31 - Test builders cross between two default participants
With STP on by default, hand-written tests that never named a participant would self-match. The
buy-side builders default to `P1` and the sell-side builders to `P2`, so an unnamed cross is a normal
trade (the old scenarios keep their meaning). Stories print a participant only when it is not that
side's default. Story S21 was updated on purpose: the same participant on both sides now cancels the
resting order instead of trading.

## D32 - Pre-trade risk gate in front of the book
`src/risk/riskGate.ts` is pure and runs inside the engine step, before `book.apply` - never inside
the book (a test checks that `src/book` and `src/reference` don't mention risk). It checks new orders
and amends (cancels are never blocked):
1. **max order qty** per participant (default limit; an override per participant wins field by field);
2. **price collar**: a priced order (limit/IOC/FOK, or an amend's new price) must be within
   `collarTicks` of the last trade price; no check before the first trade; market orders have no
   price, so they are not collar-checked (a known gap: a market order can still sweep far);
3. **max absolute position**: `position + own open buys + qty <= max` for a buy and
   `position - own open sells - qty >= -max` for a sell, so even if every open order filled the
   participant stays within the limit. Open qty is found by walking the book (O(R)), only when a
   position limit applies. (Until D70 the code had another rule for traders who were beyond their limit. Since D89 it goes
   through their own orders, not through the book.)
A rejection is `Rejected { orderId, reason }` with a new reason (`risk: ...`). The command still got
a seq and is in the log (the sequencer logs every command before the engine sees it), so replay
reproduces the same rejection. A risk-rejected order never reached the book, so it burns no id.
The gate runs before the duplicate-id check, so a duplicate that also breaks a limit is reported as
a risk reject. Positions and the last trade price are updated from Fill outputs; the maker's
participant comes from `OrderBook.ownerOf()` (the book keeps the participant of every accepted id
next to the used-id set, D8).

## D33 - Risk config is a logged ConfigSet command
`ConfigSet { config }` replaces the whole config (collarTicks, maxOrderQty, maxAbsPosition,
overrides[]). It goes through the sequencer and the log like any command, so a replay applies it
at exactly the same point; no separate log header is needed. It produces no outputs. `Command`
(what the book handles) stays separate from `EngineCommand = Command | ConfigSet` (what the log
holds). Log: only set keys, fixed key order; the reader checks positive integers, known keys and
unique override participants. v2 only.

## D34 - Hash format v3 includes the risk state
Config, positions (non-zero, sorted by participant) and the last trade price change future
results, so they are state. Canonical form:
`"risk":{"config":[collar,maxOrderQty,maxAbsPosition,[[participant,maxOrderQty,maxAbsPosition],...]],
"positions":[[participant,lots],...],"lastTradePrice":price|null}` (unset values are `null`,
overrides and positions sorted, so the order they were given in doesn't matter).
As in D23: `examples/sample.checkpoints.ndjson` was renamed to `examples/sample.checkpoints.v2.ndjson`
and regenerated with the CLI; both older files are kept and tested to differ from the current hashes.
(Legacy orders all belong to one participant, so the sample's positions stay 0; the last trade price
is what changes its hashes.)

## D35 - Positions and PnL: a pure projection with FIFO lots
`src/projection/positions.ts` folds (events, outputs) into, per participant: position (signed lots),
average entry price and realised PnL. It needs nothing but the log: `replay` produces the outputs,
the projection reads participants from the accepted new-order events and the taker side from the
command (or the `Amended` output). The replay CLI prints it.
- **FIFO lots**: a fill first closes the oldest open lots of the other direction, then opens a new lot
  with what is left. Realised PnL for closing q lots opened at p0 with a trade at p1 is
  `(p1 - p0) * q` (long) or `(p0 - p1) * q` (short): always an integer number of ticks x lots.
  Average-cost accounting would make realised PnL a fraction, so FIFO was chosen.
- **Average entry** is exact: `{ num, den }` = (sum of price x qty over open lots) / |position|,
  reduced by the gcd; `null` when flat. No floats anywhere.
- Properties: positions always sum to zero; replaying the log gives the same report every time; the
  non-zero positions equal the risk gate's positions (two independent computations agree).

## D36 - L3 feed: order-level messages from a before/after diff by order id
`src/marketdata/l3.ts`: `OrderAdded` (appended at the tail of its level), `OrderReduced` (new qty,
keeps its place), `OrderRemoved`, and `Trade` (with the maker id), with a gap-free `seq` of its own.
Built like the L2 feed (D16): compare the book before and after each event, by order id. An order
whose price changed or whose qty grew lost its place, so it is `Removed` then `Added` (the client puts
it at the tail, exactly where the engine put it). Per event: Trades, then Removed, Reduced, Added.
The public feed has no participant. `L3Client` rebuilds the full book; a property checks it equals
the engine's book (ids, FIFO order, qty) after every event and that its L2 view equals the L2 client.
CLI: `npm run feed -- <log> --level 3` (default `--level 2`).

## D37 - All file access goes through a FileSystem interface
`src/storage/fs.ts` defines `FileSystem` (read, create, append, truncate, rename, fsync, fsyncDir,
list, remove, mkdir). `src/storage/nodeFs.ts` is the only file that imports `node:fs`; the CLIs use
it. `MemoryFileSystem` is the in-memory one: the web app runs its log on it, and tests use it to
simulate crashes. Its crash model: file content is durable only up to the last `fsync` of that
file, and a created or renamed name only after `fsyncDir` of its directory; `crash(keep)` keeps the
durable part plus a torn tail of chosen length.

## D38 - Log format v3: a CRC-32 per record
The writer writes `{"v":3,...,"crc":"8 hex"}` where the CRC-32 (IEEE, as in zlib) is computed over
the record's exact text with `,"crc":"..."` removed. Checking the exact text (not a re-encoded object)
catches any changed character. Still NDJSON; v1 and v2 records are still read, and a log may mix
versions (an old log continued by the new writer). `encodeEventV2` stays for compatibility tests.
The state hash does not change (the log format is not state), so the sample checkpoints stay valid.

## D39 - Durability policy and fatal fsync errors
`FileLogWriter(path, fs, durability)` with `none | per-event | batch(N)`. The exchange appends to
the log before applying an event, so with `per-event` an event is on disk before it changes the
state or is acknowledged; with `batch(N)` a crash loses at most the last N-1 events; with `none`
only what was flushed (snapshots flush) survives. An fsync error is thrown and the exchange must
stop: after a failed fsync the kernel may have dropped the dirty pages, so retrying could report
success for data that is gone (the PostgreSQL "fsyncgate" lesson).

## D40 - Snapshots: canonical state + hash, written atomically
`snap-<lastSeq 12 digits>.json` = `{v:1, lastSeq, hash, state, owners, filled}` where `state` is
the exact canonical JSON the state hash is computed from (D50 adds a hash for the other two). On load: check `sha256(state) == hash`,
rebuild the engine state, and check that the rebuilt state hashes to the same value (so a state
text that parses but would rebuild differently is rejected). `owners` (participant of every used id)
and `filled` (lifecycle counts) are not in the hash but make the restored book identical inside.
Written as temp -> fsync -> rename -> fsync dir, so a crash leaves either no new snapshot or a complete one.

## D41 - Recovery: longest valid log prefix + newest trusted snapshot
(D63 changes what happens at a bad record: only a write that was not finished is still cut off without being asked.)

Scan the log; stop at the first torn, corrupt (checksum/parse) or out-of-sequence record and cut the
file there (so new appends start from a clean end). Use the newest snapshot that decodes and is not
beyond that prefix; replay the rest. The guarantee, checked by fault-injection properties: the
result is exactly the state after some prefix of the log (matching hash), recovery never throws on
bad data, and no event is invented. `npm run recover -- <dir>` prints what it did.

## D42 - Trading phases as a union, changed by a logged PhaseChange
`TradingPhase = PreOpen | Continuous | ClosingAuction(Input | NoCancel | RandomClose) | Closed`
(`src/auction/phase.ts`). `PhaseChange { to, ... }` goes through the sequencer and the log, so a
replay changes phase at the same seq. A change that the table does not allow is answered with
`PhaseChangeRejected` and changes nothing. The market **starts in Continuous**, so every older log
(none has a PhaseChange) replays exactly as before. Accepted commands per phase:
- PreOpen, Closed: Cancel only. Continuous: everything (the normal book).
- Auction Input: at-auction (market) orders; at-auction limit orders within the stage-1 band
  `[ceil(ref x (100-X)/100), floor(ref x (100+X)/100)]` (never below 1 or above 2^53 - 1); cancels; amends of
  limit orders within the band. NoCancel and RandomClose: at-auction orders and limit orders within
  [min, max] of the lowest ask and the highest bid recorded at the end of Input (the stage-1 band if
  a side was empty); no cancels or amends. IOC, FOK and post-only are refused in the auction.
- The reference price and X come in the AuctionInput change (the operator decides them; HKEX
  derives the reference from recent prices - not modelled).
- **Random close**: the AuctionRandomClose change carries `seed` and `window`; the close falls at
  `closeAt = changeSeq + 1 + (mulberry32(seed) mod window)`. Before handling the first event whose
  seq reaches closeAt, the engine uncrosses and moves to Closed; that event is then handled as Closed.
  The engine has no clock (D12), so "time" is the event count; the seed is in the log, so replay is exact.
  An explicit change to Closed during the auction uncrosses at once. (In a halted market nothing uncrosses: D88.)
Modelled on HKEX's Closing Auction Session, not an exact copy.

## D43 - The uncross: one price, maximum volume, fixed tie-breaks
Limit orders entered in the auction rest in the book **without matching** (the book may be crossed
until the uncross); at-auction orders wait in a list in the phase state (they have no price), and
their ids are burned in the book (`reserveId`). At the uncross (`src/auction/uncross.ts`):
candidates are every limit price plus the reference price; pick (1) maximum volume,
(2) minimum |surplus|, (3) market pressure - all buy surplus: highest price, all sell surplus: lowest,
(4) the price closest to the reference (equidistant: the lower one; this last rule cannot actually
decide anything, because the reference price is itself a candidate and wins any such tie).
Allocation: at-auction orders first (arrival order), then limits by price and FIFO; buys and sells are
paired greedily until one side has nothing left, so at most one order per side is partly filled, and every
fill is at the one price.
After maximum-volume allocation the remaining book is not crossed (a property checks it).
Fills carry `auction: true`, with makerId = the sell order and takerId = the buy order (there is no
aggressor; the feed shows `aggressorSide: "Auction"`; risk and positions treat the buy as the taker).
Unfilled at-auction orders are cancelled. Outputs: `Uncrossed {price, volume}`, the fills, the
cancels, then `PhaseChanged Closed`. During the call the L2 feed publishes `Indicative` (price,
volume, imbalance and its side) after every event. The reference (`src/reference/referenceAuction.ts`) counts demand and
supply at every candidate by scanning every order and has its own tie-break code, and the real
uncross is tested against it.

**Two orders of the same trader may trade with each other in the uncross.** Self-match prevention (D30) is for continuous trading, where a new order meets one resting order after the other. In the uncross it
does not run, whatever the orders say, and that is on purpose:
- The price comes from all orders together. An order that is taken out because of its owner changes demand or supply, and with them the price for everybody. The indicative price would not be the one that comes out.
- Nobody has come to anybody. "Cancel the resting one" or "cancel the aggressing one" says nothing when all orders trade at the same moment.
- Who trades with whom only follows from the order in which they are paired. The trader gets the same lots at the same price either way.
- The exchange that this auction is modelled on does the same: at HKEX the service is for the
  [continuous trading session](https://www.hkex.com.hk/Services/Trading/Securities/Overview/Trading-Mechanism/Self-Match-Prevention).

What it means for the trader: such a trade does not change their position, and it is in the volume of the auction. A trader who does not want it cancels one of the two sides while the phase allows it.

| Rejected | Why |
|---|---|
| To take own orders out before the price is found | the price then depends on whose orders they are; and which of the two has to go is a new rule that no trader has asked for |
| To find the price with all of them, and not to pair own orders | lots that have to trade at this price may then find nobody, and after the auction the book would be crossed |
| To say it as a flag on the trade | whose orders they are is in the log. Whoever watches for trades with oneself finds them there |

## D44 - Hash format v4 includes the trading phase
The phase (and the auction's reference price, band, NoCancel range, close event and waiting
at-auction orders) changes future results, so it is state:
`"phase":["Continuous"] | ... | ["ClosingAuction",stage,ref,[lo,hi],[lo,hi]|null,closeAt|null,[[id,participant,side,qty],...]]`.
As in D23/D34, `examples/sample.checkpoints.ndjson` became `examples/sample.checkpoints.v3.ndjson`
and was regenerated with the CLI; all older files are kept. Snapshots (D40) save and restore it.

## D45 - A second price-level structure: the tick ladder, behind one `LevelIndex` interface
The real book reaches its levels only through `LevelIndex` (`src/book/levelIndex.ts`): `get`, `add`,
`delete`, `best`, `walk` (best price first, stoppable) and `size`. Two implementations:
- `SortedLevels` - the D11 sorted array (best last) + `Map`; **still the default** (`new OrderBook()`).
- `TickLadder` - `new OrderBook({ kind: "ladder", lo, hi })`: an array of slots indexed by
  `price - lo` over [lo, hi] and the index of the best occupied slot. Level find/add/remove is O(1);
  when the best level empties, the next one is found by scanning towards worse prices (cost = the
  gap). Prices outside the band go to a `SortedLevels` overflow, so no price is refused and results
  never depend on the band; overflow prices better than the band are walked first, then the band,
  then overflow prices worse than it. Memory is one slot per tick in the band.
The structure is a construction option, not state: it is not in the log, the state hash or snapshots,
`clone()` keeps it, and `initialState(levels?)` passes it through. The reference book is unchanged.
Tests: the BOOKS list (stories, differential, invariants) gains "real (tick ladder)" with the narrow
band 98..102 so the overflow paths run; `test/book/ladder.prop.test.ts` checks byte-identical outputs,
snapshots and engine state hashes against the sorted array; new invariant V15 (the index's best
level is the first one walked and its size counts every level). The ladder is not used by the
replay/simulate/web paths; it exists to be measured and compared.

## D46 - Benchmark: seeded workload, warm-up, per-command HDR histogram, no numbers in the README
`npm run bench` (`src/cli/bench.ts`) times `OrderBook.apply` per command with
`process.hrtime.bigint()` into `hdr-histogram-js` (a dev dependency, imported only by the
bench CLI, never by the core or the web app). The workload (`src/bench/workload.ts`) is seeded
(mulberry32): a prefill with orders on every level of both sides (`--depth`), then a measured stream
shaped by `--cancel-ratio` and `--cross-ratio`. Each run starts from the same prefilled book;
`--warmup` runs are discarded; output is p50/p99/max per run and over all runs, with CPU model,
core count, OS and Node version. Only the book is measured (no sequencer, log, feed or risk).
No numbers go into the README: they depend on the machine, so docs/development.md explains how to
measure, and has one laptop's figures with the conditions they were taken under. A test checks the workload is reproducible and gives identical outputs on the
sorted array, the ladder and the reference book.

## D47 - The web app uses every engine feature through the same commands
`web/` offers what the engine has: FOK, post-only, the STP mode, amend, phase
changes (with the auction's reference price and band, and the random close's seed and window), the
auction view and a positions panel. Nothing is reimplemented: the ticket builds the same domain
commands with the same validating constructors (`buildCommand`, `amendCommand`, `phaseCommand` in
`web/src/exchange/session.ts`), the session submits them to `LiveExchange`, publishes the feed with
`indicative(state)` during the auction, and folds positions with `PositionProjection`. The STP
field is written only when it is not the default, so default orders look the same in the log as
before. Without a server (D58) the page keeps its log in memory (D37), so a reload starts again from the sample log.
The Pages workflow builds `web/` alone, without the root `node_modules`. That works because the core has
no runtime dependencies: the benchmark's `hdr-histogram-js` is imported only by `src/cli/bench.ts`.

## D48 - Deterministic simulation of the durable exchange
`npm run sim` runs the real `DurableExchange` on a simulated disk. One seed decides everything: the
commands (every type), power cuts, failed fsyncs, flipped bits, restarts, the durability policy and the
periodic snapshots. So a failure is reproduced by its seed alone. The idea is the one FoundationDB and
TigerBeetle use, reduced to one process and one directory.
- **The plan comes first** (`src/sim/plan.ts`): `planFor(seed, steps)` makes the whole list of steps
  before anything runs. A longer plan of a seed starts with the shorter one. Any part of a plan is a
  valid plan (a step that makes no sense at some point does nothing), so a failing plan can be
  shortened by dropping steps (`src/sim/shrink.ts`). The result is 1-minimal: every step that is left
  is needed. It is not always the shortest list that exists.
- **Each seed also picks how often each fault happens**, sometimes never. With all faults in every run
  the log would always be short, because a flipped bit in the log cuts it.
- **The oracle** (`src/sim/simulator.ts`) is a plain in-memory engine that is fed the same events. How
  many records should survive is not taken from recovery: the simulator keeps the text of every record
  it caused and compares it with the file, without looking at checksums.
- **What counts as acknowledged**: an event whose `submit` returned, and every event that a reopened
  exchange answers with, because a client can see it from then on.
- A failed fsync can be set to hit the n-th fsync from now, so it also lands inside a snapshot or
  inside recovery. A failed fsync followed by a power cut is the same as a power cut at that point.
- The code is in `src/sim` and not in `test/`, because the CLI runs compiled code (D18). It uses the
  mulberry32 PRNG of `src/bench/workload.ts`; `test/purity.test.ts` checks that it uses no clock and no
  other randomness.
- CI runs a fixed range of seeds on every push; `.github/workflows/simulation.yml` runs a larger range
  by hand.
Not simulated: a disk that reports success for data it did not write, a write that lands in the wrong
place, more than one process on the directory. The in-memory disk is kinder than a real one in two ways: a
truncate is durable at once, and data survives in the cache after a failed fsync (see D49).

## D49 - A restart keeps the promises too (extends D39 and D41)
The simulator found four cases where each part did its job but a promise was broken across a restart
(BUG_DIARY B3 to B6). The rules since then:
- **Any error stops the exchange.** After `submit`, `snapshot` or `flush` throws, the `DurableExchange`
  refuses all further work until `open()` has recovered. The log may hold a record that this object never
  applied, so its next seq would be used twice.
- **What recovery returns is durable.** `recover()` always fsyncs the log and then the directory. The
  records it read may only have been in the operating system's cache, and the new log writer does not
  know about them, so neither `batch:N` nor a snapshot would have flushed them.
- **The log's name is durable before the first event**, also when the process that created the file died
  before its directory fsync.
- **A snapshot beyond the valid log is set aside** (since D63 only when a loss is accepted): `recover()` renames it to `<name>.stale`. The log
  goes on along another history from the cut, and once it was long enough the old snapshot was accepted
  again and gave a wrong state. It is renamed and not deleted, because after a damaged log it may be the
  only copy of those events' effect. Its seq is read from the file name, so an unreadable snapshot is set
  aside as well; a snapshot whose content is from another seq than its name says is skipped.
- On Windows `nodeFs.fsyncDir` does nothing, because a directory can't be fsynced there the way it can on
  Linux and macOS. The guarantees about file names are then those of the file system itself.
Known limit: after a failed fsync some kernels mark the lost pages as clean, so a later fsync reports
success for data that never reached the disk. A restart without a reboot reads those pages from the cache
and trusts them. Closing this would need recovery to rewrite the log to a new file; it does not.

## D50 - Snapshots hash the owners and filled quantities too (extends D40)
`owners` and `filled` are not part of the state hash. D40 left them unprotected because they never change
the outputs of the book. But the risk gate books a maker's fill on the owner of its order id (D32), so one
changed character in `owners` moved a position to another participant after recovery (BUG_DIARY B7).
A snapshot now has a last field `detailsHash`, the SHA-256 of `[owners, filled]`, checked against the
rebuilt book like `hash`. Fields that are not known are refused, so a damaged field name does not switch
the check off. The version stays 1, as for other optional additions (D28): snapshots without the field are
still read, with the weaker check they were written with. The state hash and the log do not change, so
every older log, checkpoint file and snapshot stays valid.

## D51 - A TLA+ model of recovery, checked with TLC
`spec/Recovery.tla` models D37 to D41 and D49: append, fsync by policy, snapshot (temp file, fsync, rename,
fsync the directory), power cut, death of the process, one damaged record, and recovery step by step.
`npm run tla` checks it with TLC. docs/tla.md maps every action to its function.
- **The state is the list of applied events, not their count.** With a count, a snapshot from a cut-off
  history (B4) looks the same as a right one.
- **Every step can be left out** through the constant `Skip` (`spec/variants.json`). `npm run tla` runs the
  model once as it is and once without each step, and fails if a broken variant has no counterexample or if
  some action is never taken. So a model that says nothing would not pass.
- The model was written after B3 to B6 were fixed. Leaving out the four fixes gives four counterexamples,
  which shows that the steps are needed; it is not how the bugs were found.
- Tools: Java, and `tla2tools.jar` 1.7.4 (TLC 2.19), downloaded by `scripts/tla.mjs` with a pinned SHA-256
  and not committed. 1.7.4 is the newest release that is not marked as a pre-release.
- It runs by hand (`npm run tla`, or the manual workflow `tla.yml`), not in `npm test` or in the normal CI
  run, because it needs Java. `test/tla.test.ts` checks the documentation against the model and the code.

## D52 - Real market data: LOBSTER files rebuild the book through the project's own L3 client
`npm run lobster -- <messages.csv> <orderbook.csv> [--levels n]` reads one stock and day in the LOBSTER format
(NASDAQ data, two CSV files with one row per event) and rebuilds the book.
- **Units**: LOBSTER prices are dollars x 10000, always integers. One engine tick is one of these units
  (0.0001 dollars) and one lot is one share. Nothing is divided, so no price or size is rounded (D1).
- **Mapping** (`src/adapters/lobsterRebuild.ts`): new order -> `OrderAdded`; partial cancel -> `OrderReduced`;
  delete -> `OrderRemoved`; execution -> `Trade`, then `OrderReduced` or `OrderRemoved` for the resting order.
  The direction column is the side of the resting order, so the aggressor is the other side.
- These messages go to the same `L3Client` that reads the engine's own feed (D36). After every row its best n
  levels must equal the orderbook row. The first difference is reported with its row number and ends the run.
- `L3Client` now keeps a total per level and answers `top(n)`, `order(id)` and `ordersAt(side, price)`, so a
  comparison after every row does not visit every order. A property checks these against the plain lists.
- **Bad rows** are reported with file and line number, like bad log lines (D14). They never crash the reader.
- **No real data in the repository**: the LOBSTER website states no licence that allows passing the files on.
  `examples/lobster/` holds a small hand-written pair with invented numbers.
- The tests write generated engine runs in the LOBSTER format with a writer that shares no code with the
  adapter (`test/support/lobsterWriter.ts`) and read them back.

## D53 - What a LOBSTER file cannot show, one rule each
A file starts in the middle of the day and shows only the best N levels. What it does not show is never
guessed; every row that is not applied is counted with its reason.
- **Orders from before the file**: the first orderbook row is the starting book (message 1 is already in it).
  All of its quantity belongs to an "unknown order" per level. A message about an id that was never seen takes
  its size off the unknown order of its level. The unknown quantity was there before every order that joins the
  level later, so it is put first in the queue (an assumption, see D56).
- **Levels below the published depth**: when a level drops out of view it is forgotten, because the file no
  longer reports what happens there. When a level comes into view from below, its quantity is taken from the
  orderbook row and counted. That is allowed only for a price worse than everything that was visible, and only
  if all N levels were filled. A level that appears anywhere else is a mismatch.
- **Hidden executions** (type 5) never were in the visible book: skipped and counted.
- **Cross trades** (type 6): skipped and counted; they do not trade against the visible queue.
- **Trading halts** (type 7) do not change the book, and the orderbook row repeats: skipped and counted.
- **A message that does not fit** (unknown level, more than is left, wrong price or side): skipped and
  counted. If the file is right and the rebuild is wrong, the comparison of that row shows it.

**Would our engine have filled the same orders?** `--engine` (`src/adapters/lobsterEngine.ts`, separate from
the rebuild) replays the feed as commands to the real `OrderBook` and compares the order it picks for every
execution with the recorded one. It is only a report: the engine is never changed to fit the data, and a
difference is not always a mistake, because the record does not show rules that depend on the trader or on
hidden orders. After a difference the engine starts again from the recorded book.

## D54 - The engine a second time, in OCaml, compared byte for byte
`ocaml/` holds both books, the risk gate, the phases, the auction and the log reader in OCaml. `npm run ocaml:diff`
replays the same logs with both engines and compares every output, every state hash and the final state. How it
is built and what it covers: [docs/ocaml.md](docs/ocaml.md).
- **Why a second language**: the reference book finds mistakes in the data structure, but it shares the types, the
  engine step, the log reader and the number type with the real book. The OCaml engine shares only the rules.
- **The text to compare** is defined once (`src/replay/canonical.ts`). A checkpoint line in it is the same as in a
  checkpoint file, so the committed checkpoints are checked too.
- **An immutable book**: one balanced tree per side, sorted by price and arrival, O(log R) per operation. The
  TypeScript book is O(1) in the usual cases; the port is about being right, so it has the simpler structure.
- **Damaged logs too**: both readers must keep the same valid prefix. That is why the OCaml JSON reader is written by
  hand: yojson reads more than JSON.
- **Range**: prices, quantities and ids go from 1 to 2^53 - 1 in both, and so does every position (D74). Totals over several traders can be
  above that: the volume and the surplus that an auction reports, and a level in the feed. In TypeScript they are then rounded, in OCaml
  exact up to 2^62 - 1. What is traded, and at which price, does not depend on them (B8, B28).
- **Not ported**: writing logs, snapshots, recovery, feeds, PnL, the simulator.
- **Versions** (dev only, not needed for `npm test`): OCaml 5.2.1, dune 3.25.0, ppx_expect v0.17.2, digestif 1.4.2
  (SHA-256). They are pinned in `ocaml/dune-project`; CI installs them with `ocaml/setup-ocaml@v3`.

## D55 - Mutation testing for the OCaml engine with a script
There is no OCaml plugin for Stryker, so `scripts/ocaml-mutants.mjs` changes the text of `ocaml/core` and `ocaml/log`
in many small ways, one at a time, in a copy. Each change is built and then has to be noticed by the random logs
of `ocaml:diff` or by the OCaml tests. A change that does not compile is not counted: there the type checker was
the test. Survivors are in docs/mutation-notes.md, like the ones from Stryker (D26).

## D56 - The first real LOBSTER file: what it changed (extends D52, D53)
`npm run lobster` was run on a free sample from the LOBSTER website: Amazon, 2012-06-21, 10 levels. The rebuilt book
equals the published one after every row. The file showed three things that the generated files had not:
- **Times with more than 9 decimals.** They are rounded to the nearest nanosecond (BUG_DIARY B10). The rebuild uses
  only the order of the rows, never the time.
- **The unknown quantity of a level is not always first in the queue**, as D53 assumes. Some orders that appear right
  at the opening were filled before quantity that the first row already had. The levels are right either way; only
  `--engine` depends on it. It now counts apart, and without examples, the executions where our engine picks quantity
  whose place in the queue the file does not show.
- **A few executions pass over the first order of a queue**, and the file does not show why. Most of these orders are
  filled right after that, at the same time. They stay in the report as differences. The engine is not changed.

After the first row only the last visible level is ever taken from the orderbook file, because one message changes one
level. So with `--levels 9` on a file with 10 levels, the rebuild has worked out everything that is compared.
The sample has no trading halt and no cross trade. The tests and `examples/lobster/` cover those.

## D57 - The web app runs the simulator and the LOBSTER rebuild
Two more pages, on the same code as the commands:
- **Crash test** runs one seed of the simulator (D48) and shows the disk after every step. `simulate()` takes the disk to
  run on, so the page can keep a copy of it, and what recovery would bring back comes from the real `recover()`.
- **Undo a fix**: `BrokenDisk` (`src/sim/brokenDisk.ts`) is a simulated disk on which one step of recovery has no effect.
  With it the bugs B4 to B6 are back, without a second version of the recovery code. `UNDOABLE` has a seed that shows
  each of them, and a test keeps those stories as they are.
- **Real data** compares LOBSTER files row by row (D52). `Rebuild` is the loop of `rebuild()` as a class that can stop
  after every row. Files that a user chooses are read in the browser tab and go nowhere.
- `shrinkAlike()` shortens a run as long as it fails in the same way. A shorter list that fails for another reason would
  tell another story than the one on the page.

## D58 - A server: one market for everybody, and every browser is a replica
`npm run serve` runs one `DurableExchange` behind HTTP (`src/server`). The web app looks for a server and otherwise works as
before, with one exchange per tab.
- **Clients get the log and replay it.** The engine is deterministic and already runs in the browser, so the same events
  give the same state there, and all views of the Trade page stay as they are. The wire format is the log format (D38), with
  its checksums. The server's state hashes show that a replica is right. A real exchange sends feeds instead (D16, D36) and
  hides who trades; here everybody sees everything, and a client that joins has to replay the whole log. If that becomes too
  long, it could start from a snapshot, as recovery does (D41).
- **A long poll, not WebSocket or server-sent events.** Node has no WebSocket server of its own, so that would be the first
  runtime dependency. Server-sent events do not get through Cloudflare's quick tunnels, the easiest way to show a server on
  one's own computer to somebody else. A long poll is an ordinary request, and because it names the client's last event, a
  broken connection needs no special care. Events that happen while an answer is on its way come together in the next one.
  What it costs: a request per client and event, and one open connection per page. Over HTTP/1.1 a browser opens at most six
  connections to one address, so a seventh window of the same browser finds no server.
- **The checksum in the request** proves that the client's last event is an event of this log. If the directory was replaced
  or lost its end, the client is told so and starts again from 0.
- **The server checks only what the engine can't know**: whose name it is, whose order it is (D19), and how many commands
  come in a second. New orders get their id from the server. Orders are read by the log reader's `parseCommand`, so the
  server accepts exactly what the log can hold. Prices, sizes and phases are the engine's business: its rejections are in the
  log, the server's refusals are not.
- **Tokens are HMACs of the name**, with a key that is kept next to the log. There is no list of tokens to store, and they
  are still good after a restart. One token can't be taken back; a new key ends all of them.
  (D75 changes this: a token ends, and can be taken back.)
- **Every event is fsynced before it is answered** (`per-event`, D39), so nothing that a client has seen can be lost in a
  crash. With `batch:N` or `none` a client can know more than the recovered server; it then starts again from 0.
- **One server per market.** Two servers on one directory would both append to its log, and recovery would drop everything
  after the first double seq. A server therefore holds a local address (a named pipe or a socket file) that is made from
  the path of its directory. The operating system frees it when the process ends, also after a crash, which a file with a
  process id does not do. (That was not enough: D64 adds a lock on a file in the directory.)
- **After a disk error the process ends**, because the exchange must not go on (D49). The next start recovers.
- **The house** (`src/server/house.ts`) sends ordinary commands from a seeded generator, and only while somebody is
  connected, so that the log does not grow for nobody. It is quiet in an auction.

## D59 - A number for every command, and no version cuts a newer log (extends D38, D41 and D58)
If the server's answer to an order gets lost, the sender can't know whether the order is in the market. Sending it again
could make two orders of it. So whoever sends a command can give it a number of their own, the ref. The log keeps it, and a
command that comes twice is recognised, also after a restart.
- **The same ref and the same command: nothing happens**, and the answer names the place of the first one in the log. The
  same ref with another command is refused (`used`). Refs of two traders have nothing to do with each other.
  (What the operator does has refs of its own since D88.)
- **The ref is looked up before anything can refuse**, also before the limit on commands per second. A trader must not be told
  "refused" about an order that is in the market.
- **Cancel and Amend can have a ref, too.** The new quantity of an Amend is what is left after it (D29). Sent twice, with a
  partial fill in between, it would bring lots back that are already traded. (With D87 it does not. The ref is still needed: an old amend that
  comes again after a newer one would undo that.)
- **A number for every command, not a counter for every trader.** With a counter the server would only have to remember the
  highest number of each trader. But a trader can have two windows open, and both would count on from the same number.
- **Refs are kept as long as the log**, because they are in it. The memory for them grows with the log, like the rest of
  the server's (D58).
- **The ref is a field of the record, next to the command.** It says something about the sending, not about the order. So the
  engine never sees it, and books, snapshots, state hashes and checkpoint files are as before.
- **The log version stays 3.** The field is only written when there is a ref, so old lines keep their bytes, as with the
  optional fields before (D28, D30). Both readers know it, and the random logs of `ocaml:diff` have good and bad ones.

The new field showed a gap in D41 (BUG_DIARY B11). A record that a version can't read counted as damage, so an older version
cut a newer log at the first new record and deleted good events.
- **The checksum tells the two apart.** If it is right, the record is exactly what somebody has written, so it is not
  damaged; this reader just does not know it. Recovery then throws `UnknownRecordError` and changes no file: it does not
  cut the log, sets no snapshot aside and does not fsync. The commands print the reason in one line.
- **Everything else is as before.** A record with a wrong checksum or without one (v1, v2) and a record out of order are
  damage, and the log ends before them. (D63 changes what recovery does then.)
- **What this asks of later formats**: every record has to end with the same checksum as today.
- It helps from this version on. The versions before it still cut such a log, and their server keeps its market in
  `data/live`. So the server now has a folder of its own, `data/market`, and going back to an older version does no harm.
  It does not start if there is only an old market, but says how to copy it.

## D60 - A lost answer: send the same command again, and say only what is known (extends D58 and D59)
The page sent an order once. If no answer came, nobody knew whether the order was in the market, and a request that got
stuck blocked the button.
- **The same command goes out again with the same ref**, after 0.5, 1, 2 and 4 seconds, until there is a definite answer.
  With D59 this can't make two orders. The rules are in `src/server/sender.ts`, without browser code, so the tests run them
  with a bad network and a clock of their own.
- **Definite is only what the server says about the command itself**: its place in the log, or a refusal that every copy of
  it would get. No answer, a status of 500 or more and the error page of a tunnel say nothing. "Too fast" says nothing
  either: an earlier copy that is still on its way can get in a second later, and then an order that was called refused would
  be in the market.
- **The log is an answer, too.** The page follows it anyway, and the first event with the ref is the command.
- **After ten seconds nothing is sent without being asked.** A market order that arrives much later trades at prices that its
  sender has not seen. The page says "not confirmed" and offers to ask again or to leave it. It does not say that the order
  was not placed, because it can't know that.
- **What stays open.** After "Leave it" a copy that is still on its way can get in; then the event log shows it. A page that is
  closed or loaded again forgets what was on its way; there, too, only the event log says what has become of it. Taking a name
  has the same weakness: if that answer gets lost, the name is taken and nobody has its token.
- **A double click is one order.** Every click has its own ref, so refs do not help here. After a click the page sends no
  other command for half a second.
- **A page that is older than the server** can't read the server's new lines. It used to start again from the first event, over
  and over and without a pause. Now it stops when the second copy fails at the same event, and asks to be loaded again.

The last two and the messages of the page were tried in a browser. There is no test for them here: browser tests would
need a new development dependency.

## D61 - Three machines: a model before any code
The market is on one machine, and the promises of D39 and D41 are about power cuts and damaged files on that machine. If it
burns together with its disk, everything is gone. `src/machines` is a model of what one main machine and two helpers would
have to do so that no confirmed order is lost. None of it is built.
- **A model first**, because the mistakes here are not in one function but in the order of things: an old main that does not
  know that it is old, a message that comes late, a machine that comes back empty. A test with real machines sees a few
  orders of events. The model tries all of them within its bounds, and tells the shortest story of a mistake.
- **Three promises and thirteen rules** (SPEC.md, Q). Every rule can be left out by its name, and then a promise has to break;
  otherwise nobody would need the rule. `npm run machines` fails if none does. A rule is one single thing: `higher` and `lock`
  could be one sentence, and so could `empty` and `both`, but then a half that nobody needs would not show.
- **What the code of a model assumes without a word is not checked by it.** The first version told one machine to begin, and
  that was the end of the change. Nothing said what the operator does if no answer comes. To tell the other machine then is
  what a person would do, and it loses orders. So the call can now be repeated, and `one` is a rule with a name.
- **In TypeScript, not in TLA+ like recovery (D51).** It runs in `npm test`, without Java, and its stories are sentences. The
  price: many people have checked TLC, and nobody but these tests has checked this search. So one of them compares it with a
  slow and simple search that knows nothing about names.
- **The search compares whole situations, not hashes of them.** Two different situations can have the same hash, and then one
  of them would be left out without a word.
- **"Nothing goes wrong" means: not within these bounds.** It is not a proof. Every kind of trouble is in one of the large
  searches (`src/machines/cases.ts`), and what goes wrong without a rule shows up within much smaller bounds.
- **What the model leaves out**: the engine, and what an order does; how a helper finds the line from which it has to copy;
  time, so it shows that nothing wrong happens, but not that something good happens in the end; two machines that burn at the
  same time; a disk that changes or forgets what was written on it. Lost messages need no step of their own, because nothing
  in the model has to happen. Only answers of a main to a helper are late as messages, one at a time; that the helper's word
  comes late is the same as a main that confirms late, and it can do that whenever it likes.

## D62 - Three machines: designed, not built
docs/three-machines.md is a design on top of D61: what is in the log and on each disk, the calls between the machines, a guide
for the operator, and what it costs. No server code belongs to it.
- **Why it is not built.** It needs an engine that applies only confirmed lines, a new record in the log, and calls between
  machines. All of that would have to be tried by a simulator with three machines, as D48 does it for one. Before that, code
  for three machines would promise more than anybody has checked. And three processes on one computer share its disk, so they
  can't show what the design is good for.
- **A person changes the main.** Machines that do it themselves need time limits and votes on top of all these rules. With a
  person every step can be followed. The price: the market stands still until somebody has noticed and done it.
- **Two of three disks**, not one and not all three: with one a fire takes confirmed orders with it, and with three one machine
  that is off stops the market.
- **The document can't drift away from the model.** The tests compare its rules and stories with what the model says today, and
  go through the operator's guide step by step in the model (`test/machines/design.test.ts`). What it says about calls, files
  and costs is not checked by anything.
- **Later** three machines were built, in another way in two points: D83 and D84.
- What it says about Raft, PostgreSQL and etcd's library is only what their own pages say; the links are in the document.

## D63 - Recovery refuses a damaged log and keeps what it cuts off (extends D40, D41 and D49)
Recovery took the first bad record for the end of the log and deleted everything behind it. That is right after a crash, when
the last write may be half done. But one flipped bit in an old record did the same: all later events were cut out of the
file, although they were undamaged and confirmed, and the server only said how many events it had (BUG_DIARY B14).
- **What a crash can leave is known** (`src/storage/logEnd.ts`). The writer appends a record with one write, and with
  `per-event` it fsyncs it before the next one. So behind the last good record there can be one record that is not complete:
  its end is missing, or a whole sector of it never got to the disk and reads as zeros. Nobody was told that this command
  counts. Only this is cut off without being asked.
- **Everything else is damage**: a whole line that can't be read, a second line behind it, a good record with the wrong
  number, zeros in a part of a sector. It was complete once, so it was durable, and so was everything before the next write.
- **A snapshot ahead of the log is damage, too**, and so is a log that is gone while snapshots are there. The log is always
  flushed before a snapshot (D40), so the snapshot proves that the log had these events.
- **Then recovery throws `DamagedLogError` and changes no file.** The message names the bad record, the good ones behind it,
  the newest good snapshot, and what can be done. The programs print it and end with exit code 2.
- **Only the operator can give events up.** `npm run recover -- <dir> --accept-loss` does what recovery did before. The server
  has no such option.
- **Nothing is destroyed.** What is cut off the log is first copied byte for byte to `log.cut-<number of its first record>`,
  and the copy is durable before the log is cut. If the log has changed since it was read, it is not cut. A file that was set
  aside in an earlier accident is never replaced; the new one gets another name (B15).
- **A snapshot names its log.** The field `log` is a checksum over all records up to its event. If somebody puts another log
  next to it, for example a good copy from a backup after a loss was accepted, the snapshot is not used. Before, recovery
  mixed the state of one history with the later events of the other, without a word (B16). A snapshot without the field is
  still read, but it counts only if a replay of the log gives the same state; so the first start after an update takes a
  little longer. Older versions do not know the field: they skip such a snapshot and replay the whole log.
- **If in doubt, refuse.** With `batch:N` or `none` several records can be on their way to the disk at once. A file system
  that writes the later ones first would leave something that looks like damage, and the market asks although nothing was
  lost that was promised. A wrong alarm costs a question, a wrong cut costs events.
- **What can't be told apart.** If the last sector of the log is wiped and what is missing would fit into one record, it looks
  like a write that did not get to the disk. Up to three short records fit into the longest one. They are cut off, and the
  start says so. No system with a single copy can do better; a second machine could (D62).
- **Rejected**: leave the bad record out and go on (later events can depend on it, so that would invent a history); go on from
  a good snapshot behind the damage (its state is right, but every browser and `replay` start at the first event, D58).

The rule about sectors and the copy before the cut are also how etcd treats its log
([`isTornEntry`](https://github.com/etcd-io/etcd/blob/main/server/storage/wal/decoder.go),
[`Repair`](https://github.com/etcd-io/etcd/blob/main/server/storage/wal/repair.go)). What every step takes for granted about the
operating system is in [docs/storage.md](docs/storage.md).

## D64 - One program per market: a lock of the operating system in its directory (extends D58)
The lock of D58 was a local address made from the path of the directory and, on Linux and macOS, from the folder for
temporary files. A second server got the same market through a link, a mount, another `TMPDIR` or another container, and
`recover` and `simulate --dir` did not ask for the lock at all (B17). After a crash two servers that started at the same moment
could both take the old address over (B18).
- **The lock is now on the file `market.lock` in the directory** (`src/storage/lockFile.ts`). The kernel ties it to the file and
  not to a name, and takes it back when the process ends, however it ends. The file stays there, empty, and is never deleted,
  so nobody can clean up the lock of somebody else.
- **SQLite takes it, because Node has no function for such a lock.** An exclusive transaction that is never finished holds an
  fcntl lock on Linux and macOS, and LockFileEx on Windows. `node:sqlite` is a part of Node, so this is no new dependency.
  (Node 24.0 prints a warning that it is experimental; a current 24 and 26 do not.)
- **Every program that may change a market takes it first**: `serve`, `recover` and `simulate --dir`. So nothing can repair a
  market while a server has it. The options that write a new file refuse the log of a market (B21).
- **The old address is still taken as well**, but only by whoever has the lock. Versions from before this one look only there.
- **The log has to have one name.** If `log.ndjson` is a link, or there is a second hard link to it, another directory could
  have a lock of its own for the same log. Such a market is not opened.
- **The writer looks before it writes.** It knows how long the log has to be. If the file has another length or is gone, the
  exchange stops and writes nothing. This finds what no lock can keep out: an older version, an editor, a network drive
  whose locks do not work, or a second server after somebody has deleted `market.lock`. Before, a deleted log was made
  anew, and the next order was confirmed as the only event in it (B19).

| Rejected | Why |
|---|---|
| A file with a process id | stays behind after a crash; whoever removes an old one can remove a new one; in two containers the same number is two processes |
| An address made from the device and the number of the directory | on Linux it exists only in one network namespace, so two containers do not see each other; elsewhere it needs a folder that all processes share |
| The program `flock` on a descriptor of ours | works on Linux, but Windows does not have it, and a small container may not either |
| A native module | a dependency that has to be compiled |
| Only the check of the length | finds the second writer when it writes, but not a recovery next to a server |

## D65 - An event can have any number of outputs: nothing that grows with the market is the arguments of a call
A command is logged before the engine handles it. So the engine has to be able to handle everything that the log takes:
otherwise the command is in the log, the exchange stops, and every later start stops at the same place. That happened to events
with very many outputs, for example one order that takes all of a deep price level, or the end of an auction (B22).
- **Why**: `list.push(...others)` and `Math.max(...numbers)` make every item an argument. The arguments of a call lie on the
  stack, and how many fit there depends on the program that runs the code: another thread, another browser or another flag has
  another limit. So the same log could be fine on one computer and not on the next, which is the one thing that a replay must
  never be.
- **Now** the engine, the auction and what is made from outputs go through such lists one item after the other. The order of the
  outputs is the same, and so is every result that there was before. A market that could not be opened any more opens again,
  without a change in its log.
- **`test/spread.test.ts` keeps it that way.** It reads the source, and every spread in the arguments of a call has to be on a
  short list of ones that stay small.
- **The OCaml engine gives the same outputs and the same state** for these events (`npm run ocaml:diff`).

| Rejected | Why |
|---|---|
| A larger stack for Node | moves the limit, and a browser has its own |
| A limit on resting orders | a new rule of the market because of a detail of the language |
| Refuse an event with too many outputs | how many there are is only known after matching, and the log has the command already |
| Skip a record that the engine can't handle | then this copy of the market differs from the others |

## D66 - A log is read piece by piece (extends D41 and D63)
Recovery read the whole log into one string and then made a list of all events. No string in V8 is longer than 2^29 - 24
characters, so from some length on a market with an undamaged log could not be opened any more (B24), and long before that the
memory for one start was several times the size of the file. A log only ever grows, so nothing that opens it may depend on having
all of it at once.
- **One pass.** `src/storage/logFile.ts` reads the file in pieces, cuts them at newlines and turns only whole lines into text. In
  UTF-8 the byte of a newline is never a part of another character, so it does not matter where a piece ends. `LogScan` takes one
  line after the other, with exactly the checks that there were before, and the engine follows it. No event is kept.
- **The snapshot is chosen first**, the newest one that can be read. The pass shows if it belongs to this log: at its event the
  checksum over the records so far has to be the one in the snapshot (D63). Only if it is not, there is a second pass.
- **What is refused is the same as before**, and it is still decided before any file is changed. One thing is new: if the engine
  fails at a good record, that is an `EngineError` with the number of the event. The record is not damaged, so accepting a loss does
  not help either, and nobody should be told that it does.
- **No new limit for a record.** The writer makes a record as one string and the reader reads it as one, so every record that can be
  written can be read. A longer line, or a long one with control characters (zeros, for example), was never a record. It is
  passed over without having it in memory, and it is damage like every other line that can't be read.
- **The end that is kept** (`log.cut-*`) is copied and compared in pieces, too. That the log has not changed in the meantime is seen
  by a checksum over its end, before and after.
- `Recovered.events` reads the log again when somebody asks for it. It is for tests and short logs.
- **`replay` and `feed`** go through the log in the same way (`readEvents`). They only look at it, so they still list every bad line.
  `replay` computes checkpoints only if they are asked for with `--checkpoints-out` or `--verify`.

| Rejected | Why |
|---|---|
| Read the file as bytes at once | Node refuses files above 2 GiB, and the memory still grows with the log |
| More memory for Node | the length of a string does not depend on it |
| Several shorter log files | needed only to delete old ones, and nothing is ever deleted here; a second file is a second thing that can be missing |
| Start at the snapshot and not read what is before it | faster, but damage in old records would be found by nobody (D63) |

## D67 - The server keeps the newest records in memory and reads the others from the file (extends D58)
The server had every line of the log in memory, for clients that start at the first event. Almost all requests are about the
newest events.
- `src/server/history.ts` has the newest few thousand lines and the place in the file of every 256th record. Older records are
  read when somebody asks for them, and every one of them is checked again: its checksum and its number.
- **If an old record can't be read any more**, whoever asks for it gets status 503 with the reason `damaged`, and the server says so
  once on its screen. The market goes on: its state does not come from there, and new records are good. A trader whose order was
  logged gets its number in any case.
- What the server has to know about all commands (the next order id, the refs of D59) is collected while recovery goes through
  the log, so there is no second list of events for that.

| Rejected | Why |
|---|---|
| Stop the market when an old record is damaged | the traders who are there do not need it; stopping takes the market from them and repairs nothing |
| Send the record as it is and let the client find out | the client would start again from the first event, and find it again |

## D68 - What a market can never forget is kept small, and its share of the work stays the same (extends D8, D15, D58, D59)
Two things grow as long as a market lives: the ids that were ever used, with their owners (D8, D19), and on the server the refs
(D59). Neither may be dropped, because both decide what happens to later commands. They were Maps, and a Map in V8 has room for 2^24
entries. The next order after that would have been logged and then stopped the market for good, just as in B22 (B25). Before
that every growth of the Map copied all of it at once, and the state hash went over all ids at every 25th event.
- **Ids** (`src/book/owners.ts`) are close to each other, because somebody counts them. So blocks of neighbours are arrays with the
  number of the owner, 4 bytes for an id. Where ids are far apart, a block is a short list. To go through all of them in order needs
  no sorting and no second copy.
- **Refs** are texts, so they stay in Maps, but in a list of small ones (`src/server/bigMap.ts`). (D80 has another way.)
- **The state hash** is the SHA-256 of the same text as always, but the text goes into it in pieces and never exists as a whole. The
  hashes of all versions before are the same.
- **How often the server computes it** depends on the number of ids: every 25th event at first, and half as often whenever the ids have
  doubled. A client that catches up gets the last one that there is.
- The check of a position limit (D32) goes through the open orders without making a copy of the book for every order.

| Rejected | Why |
|---|---|
| Refuse ids below the highest one instead of remembering them all | a rule for the ids of clients that did not exist: old logs would get other results |
| Forget the ids of old orders | the same, and the log of an order would no longer say what happens to a second one with its id |
| A hash that only takes in what has changed | another state hash (D15): all saved checkpoints would be wrong, and the OCaml engine would need the same |

## D69 - Snapshots follow the growth of the log, and a large one is written in lines (extends D40 and D63)
The server wrote a snapshot after every thousandth event and never deletes one. Each has every id that was ever used. So all of them
together grew with the square of the log, and so did the time that the market stood still for them. And a snapshot was one
JSON object: to write it, the whole of it had to be in memory more than once, and as one string.
- **When**: with `snapshotGrowth` (the server uses 0.25) one is written when the log is longer by that share than at the last
  one. All snapshots together are then a fixed multiple of the newest one, and the engine has to replay at most that share of the log
  after a crash. Without the option nothing changes.
- **The mark**: a snapshot also shows that the log had at least so many events, which is how a start notices that the end of the log is
  gone (D63). That must not become rarer. So where there would have been a snapshot, there is a mark at least: an empty file
  `log.mark-<seq>`, renamed at every step. The log is flushed first, as before a snapshot. A mark that is ahead of the
  log is damage, exactly like a snapshot that is, and after an accepted loss it gets the same `.stale`.
- **How**: from about 65,000 ids and orders on the format is v2 (`src/storage/largeSnapshot.ts`): one JSON value per line, so it is
  written and read in pieces. It has the same content, the same state hash, and a SHA-256 over all lines at the end. Smaller states
  are written as before, and both formats are read. An older version of this program can't read v2: it says so and replays the log
  instead, with the same result.
- The event log is not touched by any of this.

| Rejected | Why |
|---|---|
| Delete old snapshots | nothing in a market's directory is ever deleted by the program; and with this there is no need |
| Only the mark's content instead of its name | a file with content can be damaged by itself; a name is there or not, and renaming it is one step |
| Write snapshots in a second thread | the state would have to be copied for it first, which is what takes the memory |
| A binary format | smaller, but nobody can look into it |

## D70 - The position limit as D32 says it: each order is checked against its own side only
D32 has two sentences: `position + own open buys + qty <= max` for a buy and `position - own open sells - qty >= -max` for a sell.
Both engines had one instead: the absolute value of that sum had to be at most `max`. The two are the same for everybody who is
within their limit. They are not for somebody who is beyond it, which happens when a `ConfigSet` lowers it (B26).
- **Example**: position -10, the limit is lowered to 5, a buy of 2. The sentence says -10 + 2 = -8 <= 5, so it is accepted. The code said
  8 > 5 and refused it, although it makes the position smaller. Only one order of at least 5 lots would have been accepted.
- **Now** a buy can only break the limit for long positions and a sell the one for short ones. CME describes its limits in the same way:
  a long and a short usage, each with its own limit ([credit enforcement](https://cmegroupclientsite.atlassian.net/wiki/x/Aqk_Gw)).
- **Nobody gets beyond a limit** by an order that was accepted under it, even if all open orders fill. Who is beyond it already never
  gets further away.
- **An amend** counts with its new lots in place of the old ones (R5). So while somebody is over the limit with their open orders, an amend
  to fewer lots is still refused if the rest is too much. A cancel is always accepted.
- **The sum begins with the position** and the open lots are added to it. In the other order the open lots alone could be more than
  2^53, where numbers are rounded, and an order one lot above the limit was accepted (B27).
- **Old logs.** The log has the orders and not the answers. So a log with an order that was refused for the wrong reason gives another
  state now. The format of the log stays as it is, so nothing in it can say which rule it was written under. But a market has snapshots,
  and those have the state with the old answers. If a position limit was set after the first event, a snapshot only counts if the log
  still gives its state. If it does not because of this rule, recovery refuses the market, changes nothing and says what can be done
  (`OtherRulesError`). Without such a snapshot it can't know. Then `serve` and `recover` say which orders are accepted now that an older
  version refuses. The server sets its limits in its first event, so its markets are only concerned if an operator has changed them.

| Rejected | Why |
|---|---|
| Keep the code and change D32 | the rule keeps a trader from doing what the limit is for: coming back within it |
| A version of the rules in the log | the format of the log would change, and both rules would have to be kept in both engines for ever |
| Go on without a word | a trader was told "refused", and after the update the order is in the book |
| Always accept an order that makes the position smaller | a sell of 100 against a position of 10 is no reduction |

## D71 - A third market in the tests, written from the rules only
The two engines, the reference book and the reference auction were written by the same person with the same reading of the rules. B26 was in
all of them, so no comparison between them could show it. Three more kinds of checks do not depend on what the engines have in common:
- **A plain market** (`test/model/plainMarket.ts`): the whole market a second time, from SPEC.md and this file. It imports nothing, so not
  even a type or a constant can be wrong in both. It has one list of orders and counts in bigints. `test/model/plainMarket.test.ts` compares every
  answer and, every few events, the whole state. A difference is printed as a short list of commands.
- **From the outside** (`test/model/outside.test.ts`): what anybody can check who sees only commands, answers and the public state. No lot
  appears or disappears, nobody is passed over, nobody gets beyond a limit, a refused command changes nothing, and **every refusal by the
  risk gate is right**. That last question had not been asked before B26.
- **Related markets** (`test/model/related.test.ts`): other names, every price higher, every quantity times 1000, buyers and sellers exchanged,
  refused commands in between, another clock, a restart after every event. The answers have to be related in the same way. This
  needs no right answer from anywhere ([metamorphic testing](https://doi.org/10.1145/3143561)).
- **Another mix of commands** (`src/sim/marketMix.ts`): limits that are lowered in the middle, many traders, narrow and wide books, whole
  days. The logs of D54 set a limit now and then, but seldom below what somebody has. `npm run ocaml:diff` uses both.
- **What it can't do**: it is random testing, not a proof. And the plain market was written after the engine and with knowledge of it, so a
  sentence that is read wrongly in the same way again would still go unnoticed. People who write a program independently from each other tend
  to make mistakes in the same places ([Knight and Leveson](https://doi.org/10.1109/TSE.1986.6312924)).

| Rejected | Why |
|---|---|
| Only more seeds for the checks that exist | a mistake that both sides have does not show, however many logs there are |
| The plain market as part of `src/` | nothing in the program may use it, or it is not independent any more |

## D72 - A TLA+ model of matching and the position limit, with the same states and steps as the code (extends D51)
`spec/Matching.tla` has the rules of D6, D7, D29, D30 and D32, and what has to follow from them: nobody is passed over, nobody gets beyond the
limit, and whoever is beyond it can come back. [docs/tla.md](docs/tla.md) says what is in it and what is not.
- **Why, after so many tests**: B26 was a rule that did what it was written to do. A test asks if the code does the same as the rule. The model asks
  if the rule has the consequences that it is there for. With the old rule TLC finds a trader who can't come back.
- **Consequences, not rules**: the invariants say nothing about how the engine decides. `WayBackIsOpen` and `LimitHolds` would be the
  same for another formula.
- **The same states and steps as the engine**: with 3 orders the market is small enough to try everything in the real engine as well. Both
  have to come to the same list of steps (`spec/Matching.states.json`), so the model can't be about another market than the code.
  Only the states were compared at first. That did not notice the rule of B26: an order that was refused by mistake could also
  have been sent before the limit was lowered, and then the state is the same.
- **The book is in the order of priority** in the model, and not in the order of arrival. Else two books that are the same for every trader
  would be two states, and the comparison with the snapshot of the engine would not be possible.

| Rejected | Why |
|---|---|
| The auction and all order types in the model | much more to read, and the search would have to stop at two orders |
| A proof with TLAPS | the rules are small, but a proof about recursive walks through sequences of any length is a project of its own |
| Making the test vectors from TLC's output | the comparison of all states covers more and needs no second format |

## D73 - A snapshot can say by which rules it was made (extends D69 and D70)
With D70 a snapshot was compared with a replay of the whole log at every start, if a position limit had been set after the first event. In a
market with a long log that was minutes in place of seconds, every time, and only because an older version might have run it once.
- **`rules` in the first line** of a snapshot in lines (format v2) is the number of the decision that has changed an answer last, now 70. Such a
  snapshot was made by a version with the same answers, so nothing has to be compared.
- **Only where it is needed**: in markets with such a limit. Their snapshots are always written in lines, because the usual format has no place
  for another field: older versions refuse a field that they do not know. All other snapshots are written as before.
- **Versions from D69 on** read these files. They look only at the fields that they know. A snapshot that they write themselves does not say
  `rules`, so after they have run the market it is compared again.
- **After a comparison** the market writes a new snapshot at once. So it happens once, at the first start after the update.

| Rejected | Why |
|---|---|
| A new field in the usual format | no older version could read the snapshot any more |
| Comparing only a part of the log | the first order that was answered differently can be anywhere |
| A file next to the snapshot | it could be kept while the snapshot is replaced, or the other way round |

## D74 - Without a limit a position still has one: 2^53 - 1 lots (extends D32 and D54)
D54 let a position of a trader without a limit be rounded above 2^53. That was called a limitation. But a position is part of the state and of
every later decision about this trader, and a rounded one stays wrong when it has come down again (B29).
- **Now** `maxAbsPosition` counts as 2^53 - 1 for whoever has no limit. That is the largest limit that can be set, so nothing new has to be
  explained: the check, the reason ("risk: position limit") and the sentence of D32 are the same. Both engines do it.
- **What follows**: position and open orders of one side together never leave the range where numbers are exact. So the sums of the check
  are exact, too, and there is no position that TypeScript and OCaml could disagree about.
- **What it costs**: the check walks through the book. For a trader without a limit that would be new work for every order. So first it is asked
  if they would be within their limit even if every order in the book were theirs and as large as the largest one. That is almost always so.
  (Since D89 the check goes through their own orders only.)
- **Old logs**: an order that was accepted beyond this bound is refused now. Recovery notices that as in D70. It only has to look if all orders
  together were for more than 2^53 - 1 lots, and then it also finds an auction that B28 had priced wrongly.
- **`rules` in a snapshot** (D73) is 74 now. A market with a late position limit is content with 70.

| Rejected | Why |
|---|---|
| Positions as bigints | exact without any bound, but a snapshot has them as JSON numbers, so older versions would read them wrongly, and OCaml has a bound at 2^62 |
| Refusing a config without a position limit | old logs have none |
| Writing it down as a limitation, as before | a wrong risk decision is not a limitation |

## D75 - A token ends, can be taken back, and belongs to one claim of a name (extends D58)
With D58 a token was the name and an HMAC of it. So all tokens of a name were the same one, for ever, and also for somebody else who got the name after a
restart (B31).
- **The claim** is a random number, drawn when somebody takes a name. It is in the token, and only the present one is good. So a name that is
  taken anew, or whose owner says "sign out elsewhere", makes all older tokens worthless without a list of tokens.
- **Kept only when it matters**: a line in `names.key`, on the disk before the first command of this name gets into the log. So the file grows with the
  traders, not with the visitors, and a power cut can't leave a command whose owner is not known.
- **The time** in it: an hour for requests, as RFC 6750 recommends for browsers at most, and 30 days for getting a new token. One token with two times
  is less to go wrong than two kinds of tokens.
- **A name without a command** is free again when nobody has used it for an hour. Before, 997 visitors filled the server for good (B32).
- **Who and what are two questions.** `caller()` in `http.ts` says who sends a request; `market.ts` and each call decide what that person may do. A token for
  the house or for `legacy` proves nothing.
- **Old tokens** are good for 30 days after the first start of this version. The date is written into `names.key`, so that it is not moved by the next start.

| Rejected | Why |
|---|---|
| A list of all tokens on the server | a write to the disk for every visitor, and one more thing that has to survive a crash |
| JWT | a library, or our own reader of a format with options that we do not need |
| Passwords | they have to be stored, reset and guessed at; there is nothing here that is worth them (since D95 whoever wants one can have it) |
| Cookies | the browser would send them by itself, so every POST would need a protection against other sites |
| A nonce or a signature for every request | a command has its ref for that (D59), and whoever can read a request can use the token anyway. TLS is the answer to that |

## D76 - Everything that a client can take is counted (extends D58)
Before, only the commands of one trader were counted. One client could take the memory, the open files or all the places for waiting (B33).
- **By address, before the token is known**, because the first thing to protect is the server, and names cost nothing. An IPv6 client is a /64.
- **Every limit has a reason** that is not "to have one": [docs/security.md](docs/security.md) says it next to the number.
  (D88: what is refused does not count for the limit of all traders together, and the operator's commands have none.)
- **A place is given back by whoever took it, once**, when the answer is gone or the client is. So no way out of a request can forget it.
- **Long pieces of the log wait in a line** of their own. They were the one request that is much more work than an order, and it was free.
- **Connections are 64 fewer than the files that the process may open.** The market needs files, too, and it stops when it can't write (D49).
- **A mistake in one request no longer ends the process.** It still does if the market itself has failed (D49): `market.hasFailed()`.
- **The map of the counters has an end too**: whoever is back at their full budget is forgotten, and if there are too many clients, new ones share one.

| Rejected | Why |
|---|---|
| Limits only for requests without a token | a token costs nothing |
| Slowing clients down in place of refusing them | a request that waits keeps its connection and its memory |
| A list of bad addresses | somebody would have to look after it; the task of a proxy |
| Counting the connections of a proxy | then all traders together would have as many as one |

## D77 - One reading of every request, and a server that does not start half open (extends D58)
- **Host names are a list.** A page of another site can let its own name point to 127.0.0.1. The server only answers under names that it was told.
- **Strict JSON**: UTF-8, and no field twice. Node's `JSON.parse` takes the last of two equal fields; the text is read once more to find them. Fields in
  the address are treated in the same way.
- **The log is for traders** unless `--public-log` says otherwise. It has all names in it.
- **Settings are checked before anything is opened** (`src/server/config.ts`), and one that is missing stops the start. A warning that nobody reads
  is not a setting.
- **What a server that others can reach has to have**: a name or `--lan`, a ref with every command, a key for the operator that can't be guessed.
- **Files are for their owner only**: 0600 and 0700, and O_NOFOLLOW for new ones. On Windows the folder decides. (There is no O_NOFOLLOW there either, so the program looks for a link
  before it opens a new file, since B52. What is weaker there is in [docs/security.md](docs/security.md#files).)
- **A content security policy with hashes** of the scripts in the page. They are computed at the start, so a new build needs no change here.

| Rejected | Why |
|---|---|
| Allowing every host name and trusting the token | the page of another site could take a name, and read the log of a market on this computer |
| TLS in the server | certificates have to be renewed; every host and every tunnel does it already |
| A JSON reader of our own | `JSON.parse` stays the only one that decides what a text means; the check only refuses more |
| A nonce for the scripts | the page would have to be put together for every request |

## D78 - A start checks all records, but does not parse again what a snapshot stands for (extends D41, D63 and D66)
Opening a market takes time for every event that there ever was, also with a good snapshot, because damage in an old record has to be found
(D63). Most of that time was not the checking. It was `JSON.parse`, the check of every field, and texts for checksums.
- **Up to the snapshot** every record is read, its checksum is compared, its number has to be the next one, and all checksums together have to give the
  one that the snapshot names. Then these are the records that were read in full and went through the engine before the snapshot was written. So
  parsing them again can't find anything new.
- **If anything is not as it should be**, nothing of that counts, and the log is read in full from the first record as before. So every message and
  every refusal comes from the same code as always.
- **Behind the snapshot, and without one**, all records are read in full. The usual ones are read from their bytes (`src/log/quickRecord.ts`): exactly
  the text that `encodeEvent` writes, and nothing else. Everything else goes to `parseEventLine`. A test compares both for changed records.
- **The checksum** takes four bytes at once, with three more tables. The values are the same.
- **What is given up**: a damaged record whose checksum is right by chance (one in 2^32) could be noticed before if it was no JSON any more. The state
  would have come from the snapshot in both cases.

| Rejected | Why |
|---|---|
| Not reading the old part of the log | damage there would only be found when a page asks for it, or never |
| Reading it later, while the market runs | the market would confirm orders on top of a log that may turn out to be damaged |
| A file with the positions, refs and checksums of the old part | one more file that can be damaged, missing or from another log, to save the rest of the time |
| Several threads | the order of the records is what is checked; and the reading alone is quick enough now |

## D79 - Positions change in place, like the book (extends D32)
Every trade made a copy of the map of all positions. With a hundred traders that was most of the engine's time, with a thousand nearly all.
- `stepInPlace` owns the state that it gets, and that includes the positions now. It always did with the book.
- `step` copies both first, so whoever wants to keep an old state still can.

| Rejected | Why |
|---|---|
| A map that shares its parts with the old one | more code and slower for everybody, for something that only `step` needs |

## D80 - Refs are numbers in a table, and the log says what they mean (extends D59 and D68)
A ref has to be known for ever, or a late copy of an order would be a second order. As texts in Maps they were most of the server's memory, and every full
garbage collection went through all of them.
- **What is kept** for a command with a ref: its number in the log, and 32 bits of a hash of its sender and ref. That is 20 to 30 bytes, outside the heap.
- **The answer comes from the log.** Whoever has the right hash is compared with the record there: the ref, and who sent it. For a cancel or a change that is
  the owner of the order. So two refs with the same hash are not a danger, only one more look.
- **The seeds** of the hash are random for each process, so nobody can make many refs with the same hash.
- **It grows in 256 parts**, one after the other, so no command waits until all of it is copied.
- **Nothing is forgotten**, and nothing new is on the disk: every start makes the table from the log.

| Rejected | Why |
|---|---|
| Forgetting refs after some time | the promise of D59 has no end, and nobody knows how late a copy can come |
| Only a hash, without looking into the log | an order could be taken for another one. Rare is not never |
| An index on the disk | a second truth beside the log, with its own crashes. The table is small enough |
| A Bloom filter in front of the disk | saves less than half, and a repeated command would still need an index |

## D81 - A page of an old market begins with its state (extends D58)
A page replayed every event since the first one. For a hundred thousand that took seconds, for a million many minutes.
- **`GET /api/state`** gives the engine's state after one of the last events, with the place of that event in the log. From there on the page goes on with the
  log as always. Exchanges do the same for whoever joins their feed late.
- **What is in it**: everything that the state hash is of. The numbers of finished orders are ranges, without their owners, so it stays small.
- **What the page checks**: it builds the state and computes its hash. After that it compares the hash after later events with the server's, as before. That
  shows that nothing got lost on the way, and that both go on in the same way.
- **What it can't check like that**: whether the server's state is the one that the log gives. So there is a button. Then the page replays every
  event from the first one, and compares its state with the one that it had begun with.
- **What it does not know**: what somebody has paid for their position. So it shows positions, and no profits. It does not show a number that it can't know.
- **Only with more than 20,000 events.** A young market is replayed as before.
- **The server** computes it once and gives the same bytes to everybody for some time. It waits in the line for long answers (D76), and needs a token (D77).
- The server never takes a state from a page.

| Rejected | Why |
|---|---|
| The snapshot file of the server | it has the owner of every order that there ever was, and may be old |
| A state in place of the log for everybody | the page would only show what it was told |
| Profits from the server | it would have to replay everything at every start for that |

## D82 - Many newcomers are one piece of news (extends D58)
Everybody who waits is told when a new trader comes. When many come at the same moment, for example after a restart, everyone was told of everyone: 500 traders
were a quarter of a million answers, and an order waited for seconds.
- The first ten are told of at once. Then all others together, twice a second.
- Events are not touched by this: they are still sent at once.

## D83 - Three machines: Raft, with a journal beside the log (builds D61 and D62)
The design of D62 is built now, in `src/cluster`, with two changes. The operator's guide and the promises are in docs/cluster.md.
- **The protocol is Raft's** (Ongaro and Ousterhout, 2014) wherever it decides something: terms, one vote for each term, the comparison of journals before a vote, and
  committing older entries only together with one of the leader's own term. It is known, others have examined it, and the thirteen rules of D61 are all in it
  or beside it. Not taken: elections by timeout (D84), changing the number of machines, snapshots that are sent.
- **A journal of its own.** D62 wanted a term in every record of the log. Now entries wait in `journal.ndjson`, with their terms, and only what is
  committed goes into `log.ndjson`. So the format of the log stays as it is, for both engines, all tools and all old markets; the log is never cut;
  recovery, snapshots, refs and the pages work as before; and a machine can always be used alone again.
- **What it costs**: each event is written and fsynced twice on every machine.
- **A follower asks** for what comes behind its last entry, and that is its confirmation for everything before it (D62). It says it only after its fsync.
- **Before a leader takes orders** it has to commit an entry of its own and apply everything before it. Only then it knows all refs, ids and names.
- **The engine knows nothing of all this.** It gets committed events, in order.

| Rejected | Why |
|---|---|
| The term in every record of the log | a new format, for both engines, and a log whose end can be dropped again |
| A library for Raft | the project has no dependencies, and the point is to see every step. For a market that people depend on, take a library (three-machines.md, section 9) |
| Answering before the entry is on two disks | then a fire can take confirmed orders |
| The leader sends entries to its followers before its own fsync | allowed in Raft, and quicker. Not worth another order of steps to check |

## D84 - The operator starts an election, and the machines vote (changes D62)
In D62 the operator locked two machines, compared their logs and chose. That is right as long as neither the operator nor their program makes a mistake.
- **Now the operator asks one machine to stand for election**, and the others vote. A vote is on the disk before it is given, and there is one in each term. So the rules `first`,
  `again`, `newest` and `one`, which the operator had to keep, are kept by the machines, and two operators at once are no danger.
- **It asks twice.** The first question changes nothing. Otherwise a machine that can't win would stop a leader that is at work.
- **No machine stands by itself.** One that is cut off can't start anything, and every change has somebody who wanted it. The price is as in D62: without the operator
  the market stands still.
- **The very first leader**, and the last machine after two have burned, can't get a vote. `lead --alone` lets it lead if both others say that they are new.
- **Commands go to a desk** (`src/server/desk.ts`), and the web server does not know if one machine is behind it or three. Any machine takes orders and brings them to the leader. The leader
  looks at the token itself (B41).
- **A trader who does not know** whether an order counts hears just that (`not confirmed`), and the page sends it again with the same ref (D59, D60).

| Rejected | Why |
|---|---|
| The operator compares and chooses | safety would depend on a person or on a program that has crashed in the middle |
| Automatic elections | they need times that fit the network, and they decide when nobody looks. The votes are there, so this could be added |
| Sending the page to the leader's address | the token is stored for one address, and nobody could prove their name at another one |

## D85 - Keys between the machines
The machines decide together what is confirmed, so nobody else may take part. TLS with pre-shared keys (`ECDHE-PSK-CHACHA20-POLY1305`), from Node itself.
- **Every pair has a key of its own.** With one for all, each machine could speak for the two others and confirm alone.
- **The connection says who it is**, and a question that says something else is refused.
- **A connection is kept and used again**, so a question does not begin with a handshake. The questions of the protocol have connections of their own beside the ones for
  commands that a machine hands on: a command waits for its confirmation, and that needs the questions (B44).
- **Claims to names go through the journal** (D75). All machines have the same key for names, so a token is good at each of them.

| Rejected | Why |
|---|---|
| Certificates | Node can't make them, so it needs another program, a small authority, and somebody who renews them in time |
| An HMAC on every message | then replaying old ones, mixing directions and secrecy have to be solved here, and TLS has done that |
| Trusting the network, or the proxy of the web pages | the proxy does not see these connections |

## D86 - How three machines are tried (extends D48 and D61)
- **The protocol has no network, no clock and no chance in it** (`src/cluster/member.ts`), so a simulator can run it: real protocol, journal, market and engine, on three
  simulated disks, all from one seed. After every step it checks the promises, and in the end everything has to go on again.
- **Every run has other kinds of trouble.** With all of it at once hardly any order ever got through, and nothing interesting happened.
- **A search over the real code** goes through every order of steps within small bounds (`explore.ts`). It found in seconds what 20,000 runs had not (B40).
- **A TLA+ model** has every message by itself, late, doubled or lost (docs/tla.md).
- **New machines get events and not a snapshot.** They run all of them and compare the state, so nothing has to be believed. A snapshot would save about a second for a million
  events, and the log has to be there anyway. A piece of them gets one fsync at its end: the machine does not count before it has all, and nobody hears of them earlier.
- **A machine that differs is not repaired.** It stops, because nobody knows why it differs.
- **A damaged journal is never cut** where something was complete: the machine may have promised it. Cutting there is how other systems have lost confirmed data
  (Alagappan and others, 2018). Only a write that a crash has cut short is dropped, and nobody was told of that.

## D87 - An amend names the whole order (changes D29, extends D23, D32 and D44)
D29 said that the quantity of an amend is what should be left, and that this "avoids a race with fills". It is the other way round. An order can fill after its sender
has looked at it and before the amend arrives. They then have these fills and get the quantity that they asked for on top of them (BUG_DIARY B46).

An order for 10. Its sender wants 8 in the end, and while the amend is on its way 5 are filled:

| The amend says | Left after it | Filled in the end |
|---|---|---|
| 8 should be left (D29) | 8 | 13, more than was ever asked for |
| the whole order is 8 | 3 | 8, also if the amend comes first, or between two fills |

- **`newTotalQty` is the whole order**: what it has filled and what is left of it. So what is left after the amend is `newTotalQty` minus what is filled when it arrives. For every open
  order the whole is what is filled and what is left, as `OrderQty = CumQty + LeavesQty` in FIX. The answer says both: `Amended { ..., qty, filled }`.
- **As much as is filled, or less.** A trade stands. But its sender does not want more, so the rest is cancelled: `Cancelled { ..., byAmend: true }`. It is a cancel, and those are never refused
  because of a limit (D32). So neither the risk gate nor the band of the auction is asked, and a new price does not matter. Only the phase can refuse it: where no amend is accepted, this one
  is not, either.
- **A finished order stays finished**: `Rejected "unknown orderId"`, also if the amend asks for more than the order had.
- **The place in the queue** is decided as in D29, by what is left: with the same price and not more left than before the order keeps it.
- **An amend with only a new price** is what it was before. The order stays as large as it is.
- **The largest quantity of an order** (D32) is about the whole order, else one could get beyond it in steps: 9 of 10 filled, and then 10 more. The position limit is about what is left.
- **Self-match prevention** can take lots off an order (`DecrementAndCancel`, D30). They are not filled, so the order itself gets smaller. An amend that is on its way at that moment
  can bring them back, up to the quantity that it names. Never more.
- **The same amend twice** changes nothing the second time, whatever has been filled between them.

**Old logs mean what they always meant.** Which of the two a number is, is said by the name of its field, in every record. `newQty` stays what it was in both engines and in the reader of the log.
No log is changed, no record gets another meaning, and all saved hashes and checkpoints stay as they are. But nobody can send it any more: the server refuses it and says
what to send instead. (A request whose ref is in the log already is answered as before, whatever field it has.) An older version refuses a log with the new field and changes nothing (D59).

**The state hash** (format v5). What the orders have filled now decides about later events. Two states that differ only in that could go on differently, so it has to be in the hash:
`"filled":[[id,lots],...]` at the end. It gets there with the first amend by a whole quantity that is not refused. Before that it decides about nothing, so the text is the one of format v4, and no
file with checkpoints has to be renamed (D23). Snapshots have had these numbers from the beginning.

**What is filled is counted up to 2^53 - 1** and no further. Only amends of older logs can bring an order there, again and again. No amend can ask for more than that, so nothing depends on it.

**The page** asks for the whole quantity and says how much of it is filled. It sends only what is different from what the form showed when it was opened. It used to compare with the order as
it was by then: whoever changed only the price sent the old quantity as well, if something had been filled in the meantime.

How others do it:

| | The quantity of a change | As much as is filled, or less | A finished order |
|---|---|---|---|
| [FIX](https://www.onixs.biz/fix-dictionary/4.4/msgtype_g_71.html) | the whole order, with what is executed | [the order ends](https://www.onixs.biz/fix-dictionary/5.0.sp2.ep299/msgtype_8_8.html) | opened again only if both sides have agreed on that |
| [Nasdaq OUCH 5.0](https://www.nasdaqtrader.com/content/technicalsupport/specifications/TradingProducts/OUCH5.0.pdf) | the whole order, with what is executed and what self-match prevention took off | not said | the change is ignored |
| [CME iLink](https://cmegroupclientsite.atlassian.net/wiki/spaces/EPICSANDBOX/pages/457574507/iLink+Order+Cancel-Replace+and+In-Flight+Mitigation) | the whole order with "in-flight mitigation", and [what should be open](https://cmegroupclientsite.atlassian.net/wiki/spaces/EPICSANDBOX/pages/457607622) without it | [the order ends](https://cmegroupclientsite.atlassian.net/wiki/x/AYA3HQ) | [refused](https://www.cmegroup.com/tools-information/webhelp/acp-ebs-oe/Content/082.html) |

| Rejected | Why |
|---|---|
| The page works out what should be left | when the amend arrives, the page can't know what is filled by then |
| The amend also says what its sender believes to be filled, and is refused if that is wrong | nothing goes wrong, but it is refused exactly when the market is quick, and the sender has to try again while the order fills |
| "2 more", "2 less" | sent twice it counts twice |
| Another meaning for `newQty` | every old log would silently get another history |
| A switch in the log: "from here on the quantity is the whole order" | then a record can't be read without all the ones before it |
| Both fields for everybody, as a choice | one of them is the mistake |
| Refuse an amend to less than is filled | then the order stays open and goes on filling, though its sender has just asked for less |
| Lots that self-match prevention took off count as filled, as in OUCH 5.0 | then the whole order is not what is filled and what is left any more, and one more number has to be kept for every order |

## D88 - A trading halt, and one command that cancels all orders (extends D42, D43, D44, D58 and D59)
Until now the operator had one way to stop the market: the phase `Closed`. In continuous trading that works, but it takes three commands to go on. In an auction it is the opposite of a stop:
closing an auction uncrosses it, so everything trades. And nobody could cancel more than one order at a time, nor anybody the orders of somebody else, not even the operator.

| Command | Who may send it | What it does | The engine's answer |
|---|---|---|---|
| `Halt` | the operator | from here on nothing trades, and no order is taken or changed | `Halted { since }` |
| `Resume` | the operator | ends the halt | `Resumed { since }`, null if there was none |
| `CancelAll` | a trader, for their own orders | cancels all of their open orders | one `Cancelled` for each, then `AllCancelled { orders }` |
| `OperatorCancel` with a participant | the operator | cancels all open orders of this one | the same |
| `OperatorCancel` with `everybody: true` | the operator | cancels all open orders of the market | the same |

They are commands like all others: they get a place from the sequencer, are in the log before anybody hears of them, go through the journal of a cluster, count once with a ref, and are in both
engines. There is no second way into the market.

**A halt is a flag, not a phase.** It lies on top of the phase, which stays what it is, so the market can go on exactly where it was, also in the middle of an auction. As a phase it would have to
remember the one before it, and the operator could not close the day of a halted market without opening it first. The state has the number of the event that has halted it.

**A halt only takes something away.** What the phase refuses is refused in a halt as well:

| In a halted market | |
|---|---|
| New orders and amends of any kind, in every phase | `Rejected "market halted"` |
| Cancel, `CancelAll` | as the phase says: yes, but not in the last part of an auction (`AuctionNoCancel`, `AuctionRandomClose`) |
| `OperatorCancel`, `ConfigSet`, `Halt`, `Resume` | yes, in every phase |
| Changes of the phase | yes, except for one that would trade: `PhaseChangeRejected { ..., halted: true }` |

An amend that asks for less is refused, too. It could be let through, but then there would be a rule for it, and a cancel does the same. A second `Halt` or `Resume` changes nothing and says so with
`since`: whoever presses a button twice must not read an error.

**Nothing trades in a halted market**, without an exception. So a random close that is due waits, and the first event after the halt brings it about, before anything else. A halt whose own event
is the one at which the auction would close comes before the close: the button that stops the market must not be what makes it trade. An auction can be closed in a halt if nothing would trade. So there
is a way to give it up without a moment in which somebody can get in: halt, cancel all orders, close.

**A mass cancel is one event.** It is in the log completely or not at all, so there is no half of it after a crash, and no other order can come between two of its cancels. It cancels what is open at
its place in the log, and not what its sender saw. Each order is cancelled as if somebody had cancelled it alone: what it has filled stays filled, positions and the last price stay, and its id
stays used. The order is fixed: the buys as they stand in the book, the sells, and then the at-auction orders that wait, by age. The number at the end is there also if it is 0, so that "there was
nothing" and "nothing has happened" are not the same. It costs the engine what the same cancels cost one by one, but in one piece, and nobody else is served meanwhile. With the default list of prices
that is a noticeable moment only if a trader has orders at very many different prices with others between them (D45). (Not any more: D89.)

**Orders of a closing auction** are cancelled with the others, limit orders and at-auction orders. In the input part everybody can do it. After it nobody can take back an order (D42), so `CancelAll`
is refused as a whole there, with `CancelAllRejected "wrong phase"`: otherwise it would be a way around that rule. The operator can, because whether the auction takes place is the operator's decision.

**Whose orders** is always in the command. Without a participant and without `everybody` an `OperatorCancel` is no command, so a field that somebody has forgotten cancels nothing. Over HTTP a trader
sends `CancelAll` without a name, and the server puts the sender's in, as it does for a new order. The two are different types and not one with a flag: then the type alone says who may send it, and whose refs
it uses. The server refuses a name that nobody has, and says which one is close to it: in an emergency a wrong letter must not look like "0 orders cancelled".

**These commands have to get through when the market is flooded**, for that is when they are needed.
- What the operator does has no limit, not even the one for all requests of the operator's address: the program that has to be stopped may run there too (BUG_DIARY B49).
- `CancelAll` has limits of its own. A trader whose own program is out of control has used up all of their other commands, so there are 3 of these at once and then one every 2 seconds. And all traders together have 100 at
  once and then 50 a second, so that they do not wait behind the orders, and many names together still can't write more than a disk can take.
- The limit for all traders together was meant for what is written to the disk, but it also counted what was refused, and what was in the log already. One program could use it up alone, and the operator
  with it (BUG_DIARY B47).
- A request counts as what its sender is when all of it has arrived, not when it begins (BUG_DIARY B48).

**The answer over HTTP** has the engine's outputs for these commands (`answer`), because somebody in a hurry may only have a script and no copy of the market. If it comes twice with the same ref, the answer is
the same. The server keeps the last ones, and recovery brings back the ones of all events that it goes through again. After an ordinary stop there is a snapshot and the list is gone; that the command
counts is known for ever. Of 10,000 orders or more only the number is told.

**The state hash** (format v6): `"halted":N` is the last key as long as the market is halted. Without a halt the text is the one of format v5, so no hash and no checkpoint of an older market changes.
All three forms of a saved state have it. An older version refuses a log with one of the new commands and changes nothing (D59); in a cluster the leader is updated last ([docs/cluster.md](docs/cluster.md)).

**What was left out**
- *Cancel on disconnect.* A request over HTTP has no connection that means "I am here": the page asks again and again, a phone sleeps, a proxy closes what is idle. It would cancel the orders of people
  who are there. (Since D94 whoever wants it can ask for it.)
- *A halt for one trader.* What there is does it: revoke the trader's tokens (`POST /api/revoke`), so that nothing more comes from them, and then cancel their orders. In this order.
- *A halt that ends by itself, or begins by itself* when prices jump. The engine has no clock, and when to go on is a decision for a person.
- *A message on the market-data feeds.* They say what is in the book and what has traded, and never said in which phase the market is. After a mass cancel they have a message for every level or order that is
  gone, as always.

How others do it:

| | In a halt | A mass cancel |
|---|---|---|
| [CME Globex](https://cmegroupclientsite.atlassian.net/wiki/x/2A-AAg), "Pause" | only cancels; no amends, no trades | - |
| [Cboe Futures](https://www.cboe.com/document/tech-spec/content/technical-specifications/cboe-titanium-cboe-futures-exchange-opening-process-specification/supervisory-halt-re-opening-process), supervisory halt | open orders stay and can be cancelled, new ones are refused | - |
| [Nasdaq OUCH 5.0](https://www.nasdaqtrader.com/content/technicalsupport/specifications/TradingProducts/OUCH5.0.pdf) | order entry of one firm can be switched off and on | by firm, symbol, side or group; the answer repeats the request, without a number |
| [FIX 4.4](https://onixs.biz/fix-dictionary/4.4/msgType_r_114.html) | - | one report for every order, and one for the request, which can have the number of orders |
| [EU 2017/584, Article 18](https://www.legislation.gov.uk/eur/2017/584/chapter/II) | - | a trading venue has to be able to cancel the orders of a member, also at the member's request if the member can't do it |

| Rejected | Why |
|---|---|
| Use the phase `Closed` | in an auction it trades, and the way back opens the market step by step |
| A new phase `Halted` that remembers the old one | every phase would exist twice, in both engines, the snapshots and the hash |
| The server sends one cancel for each order | a crash or an order in between leaves a half of it, and in a cluster the server does not know yet what is on its way |
| The command lists the orders that are to be cancelled | the list is old when it arrives: an order that has come since then would stay |
| A halt cancels all orders at once | that can't be taken back, and most halts end with the same orders. Two buttons are two decisions |
| Let cancels through in a halted `AuctionNoCancel` | then a halt would be a way to change the result of an auction |
| Uncross at the moment of the resume | the first event after it does it anyway, before it does anything else, and there would be a second way for an auction to end |
| The number of lots in `AllCancelled` | a sum over many traders can be above 2^53 (D54). Every `Cancelled` has its own |

## D89 - Everybody's resting orders are a list of their own (extends D11, D32, D45 and D88)
Whoever wanted to know which orders a participant has in the book had to go through all of them. A mass cancel for one participant did that, even if it had two of a hundred thousand. The check of the position limit did it
for every new order, unless the limit was far away (D74). And in a mass cancel every price at which nothing was left moved all better prices one place up: with many orders at many prices, and others between them, that was
the number of orders times the number of prices. Nobody else is served meanwhile. None of it has to be:

- **A second list through the same nodes.** Whoever has an order in the book has a list of all of them, on both sides, in the order in which they got their places in the queues. An order joins it when it joins its queue and
  leaves it when it leaves its queue, in the same two functions and nowhere else. So the list and the queues can't say different things.
- **The order of the answers stays the same.** A mass cancel sorts the participant's orders by price, and two at the same price are in the list as they are in the queue, because both only ever grow at the end. The sort does not change the
  order of equal ones (ECMAScript 2019). In a book that was copied or read from a snapshot the lists are in another order, but two orders of the same price are not.
- **Empty prices go together**, after the last order: that is one way through the prices of a side, from the participant's worst one on. Everything else is done order by order, by the code that cancels a single one.
- **The check of the position limit uses the list, too.** It could not stay as it was: with the list every order takes more room, so a way through all of them takes longer. In a large book with many new orders that was
  enough to keep the operator's halt waiting. The sum is the same. It adds whole numbers, so it is exact in any order as long as it is within the largest limit, and beyond that it stays beyond (D74).
- **What it costs**: three references for each order that rests, and one look at the participant when it comes. Nothing of it is state. It is not in the log, the snapshots or the state hash, and no answer has changed.

The OCaml engine and the plain market of the tests (D71) still look through all orders. That is of use here: whatever goes wrong with a list is a difference to programs that have none.

An operator's cancel for everybody still goes through the book, because it is about all of it. At-auction orders that wait are not in the book. They are one short-lived list (D43), and a mass cancel looks through that.

| Rejected | Why |
|---|---|
| A set of order ids for each participant | the same, but it has to hash every order that comes and goes, and it stops for a moment whenever a large one grows (as in D68) |
| A number in every order that says its place in the queue | one more thing that has to be right after an amend, a copy and a restart. The list has it for nothing |
| Look through all ids that the participant has ever used (D68) | these only grow, and almost none of them is still in the book |
| Make the lists when the first mass cancel comes | that one is the one in the emergency |
| A tree for the prices | D11: almost everything happens at the best prices, and there the sorted array is hard to beat. Only this command takes out so many at once |

## D90 - A machine that has started again asks the others what it may have forgotten (extends D83 and D84)
What a machine promises (its votes, and the entries that others have counted) is on its disk before anybody hears of it. That is worth nothing if somebody puts an old copy of its directory back. The
guide said "never do this", and nothing stopped whoever did it. With the code of D83 machine 1 had confirmed an order with machine 2, an old copy of machine 2 came back, and it voted for
machine 3, which had never seen the order. It was gone, and nobody was told. In the same way two machines could lead in one term.

A disk can't say that it is old. But every promise was made to one of the two others, and that one has written down what came of it: a candidate its term, before it asked for votes, and whoever has
counted an entry the entry itself. So nobody has to remember anything new. It only has to be asked:

- **After every start a machine is `unsure`.** It does not vote, does not lead, and what it has does not count, until both others have answered: which term they know, and how far their journals go. It does
  that by itself, and it takes a moment. Meanwhile it already follows a leader.
- **Then it is sure, and careful.** It takes the newest term. Unless its own vote in it is still on the disk, it does not vote in this term any more. And it votes only for somebody who has at least as much
  as the others had, as if it still had that itself, which it may once have had.
- **The leader begins anew with every start of a follower.** What it had said before does not count for what comes later.
- **Who does not count as an answer**: a new machine that has not joined yet, for what its place in the cluster had known may be gone; one in quarantine; and an answer to a question from before the start.
- **It is the same after every start**, also when the disk is the right one, because nobody can tell the difference.

**What it costs.** With all three there: nothing, also after a power cut of all of them. But if one machine is gone, and another one starts again, the last witness is missing. Then the market stands still until
the operator says that nobody has put an old copy back: `npm run cluster -- trust <machine>`. Before, it would have gone on. A lost order that nobody notices is worse than a question to somebody who
has to be there anyway, because nobody else chooses a leader (D84).

**What it does not do.** Two old copies at once are two lost disks, and nobody promises anything about these. Whoever says `trust` about an old copy gets what D83 did. And what somebody has changed on a disk
on purpose is not looked for here.

| Rejected | Why |
|---|---|
| A number that grows with every start | a copy that was made since the last start has the same number |
| A mark in a second place on the same computer | a backup of the whole disk brings that back as well, and it would have to be written with every vote and every entry |
| The leader remembers how far each follower was | the leader can be the one that is gone, and it does not know for whom the follower has voted |
| To ask only the one that leads | it may be an old leader that has been cut off. Just then the other one is the one who knows |
| To treat every start like a new machine | after a power cut of all three nobody could begin |

## D91 - The log has a pseudonym in place of the name (changes D58, extends D75)
Every trader has the whole log, because every page is a replica (D58). So everybody could read who had sent which order, and could keep it for ever: an event is never changed. The engine does not need
names for anything. It only has to know which orders belong together, and `test/model/related.test.ts` shows that other names change nothing but themselves.

- **A pseudonym is drawn when somebody takes a name**: `T-` and eight letters or digits, 40 random bits. It stands in the log, in the snapshots, in the state for a new page and in every answer about others.
  The engines, the log format and the state hash are as before: for them it is a participant like any other.
- **The name is in two places only**: in the trader's own token, signed like the rest of it, and in the trader's line of `names.key`, which is written before their first command (D75) and in a cluster goes through the
  journal to every machine (D85). So nobody has to store anything for a visitor, and a restart loses nobody.
- **Traders know their own, the operator knows all** (`GET /api/names`, with the operator's key). That is needed: a trader calls the operator by phone and says a name. A command to the market always has the pseudonym. If
  the operator sends a name, it is refused, and the answer has the pseudonym. The server does not exchange one for the other by itself: what is in the log should be what was sent.
- **No log is rewritten.** A trader who was in the log by name before keeps that name, in the log and in the token, because the orders and positions are under it. An old log goes on with both kinds in it. Only a claim that was never
  written down is not taken over: that visitor takes the name again, and is a newcomer.
- **A name that changes hands gets another pseudonym.** That can only happen to a name without a command, but nobody has to think about it.
- **`--new-names-key` keeps the pseudonyms.** It makes tokens worthless, and nothing else says whose orders are whose.

**What it does not do.** It is a pseudonym, and not anonymity. Everybody still sees which orders come from the same trader, what that trader has gained and lost, and since when they have been there. Whoever knows one of the orders from
somewhere else knows all of them. That is the price of a log that everybody can replay. In a market from before D91 the old names stay in the log, and whoever has a copy of it has them.

| Rejected | Why |
|---|---|
| An HMAC of the name | whoever gets the key once can try all names. A number that was drawn says nothing, with or without the key |
| Numbers one after the other | they say who came first, and how many there are |
| Another pseudonym for every order, or every day | a cancel, a position and the self-trade check need to know whose order it is. The log would have to say it anyway, and then it is no secret |
| To rewrite old logs | every checksum, state hash, snapshot and copy is about the log as it is. And whoever has a copy keeps the names |
| To send every page a log of its own without the others' numbers | then no page could replay it and compare its hash, and that is what the pages are for |

## D92 - One command disables a trader (extends D88 and D91)
To disable a trader used to take two requests: revoke their tokens, and then cancel their orders. The first one is recorded in `names.key` and in no log, so nobody could find out later who was disabled, since when,
and until when. In between, or if the second request got lost, the trader was disabled with their orders still in the book. Now it is one logged command, `Disable`, and `Enable` ends it.

- **One event does both**: it cancels all open orders of the trader, as `OperatorCancel` does, and from then on refuses every new one. Nothing can come in between, because there is no between. A crash leaves both or neither.
- **The engine refuses the trader**, with a reason of its own, "trader disabled". So it holds wherever the log goes: in every replay, on every machine, for an order that a leader has already written down after it, and under the next leader.
  A disabled trader has no order left to change, so only new ones have to be refused.
- **It is state.** Who is disabled, and since which event, is in the state hash, in the snapshots and in the state that a new page starts from, but only while somebody is disabled. So every older log keeps its hashes.
- **The server refuses the trader as well, before anything is written down** (403, "disabled"). The trader's program may go on sending, and five refusals a second would fill the log for nothing. A command that was sent before still gets its old
  answer (D59). This refusal is about now and not about the command, like "too fast": the page keeps asking, and does not claim that a command was refused which could still get in after an `Enable`.
- **It works in every phase and in a halt**, because it is an operator's command. In a halted market the halt is still the first reason that a trader sees.
- **A disabled trader can still read**, for example to see what has become of their position. If somebody else has a trader's token, `POST /api/revoke` is needed as well: that is about who somebody is, and not about what they may do.
- **House traders** can be disabled like everybody else.

**What it does not do.** Nobody proves who they are outside of this market (D75), so a disabled trader can come back under another name. Their position stays: to close it for them would be a trade that somebody has to answer for. And
nobody is disabled automatically, for example after a loss. Here that is a decision for a person.

| Rejected | Why |
|---|---|
| A limit of 0 lots for the trader | the order limits have to be above 0 in every existing log, the trader's orders would stay in the book, and the next `ConfigSet` would let them in again |
| Only in the server, beside the log | an order that was on its way would get in, another machine would not know about it, and nobody could look it up |
| Revoking the tokens as part of it | the trader could not see their own position any more, and it would have to be in two files at the same moment |
| Letting the trader cancel but not send, with their orders left | that is `Halt` for one trader. In an emergency the orders have to go, and what is left would trade |

## D93 - Health checks and metrics for monitoring (extends D58, D76 and D83)
The only thing that a program could ask was `/api/status`, which is for traders: it says where the market is, and not if this server can take an order. And nothing said how the disk is doing, or how long orders take.

- **Two questions, two addresses.** `/livez`: does the program answer at all? Nothing else is looked at, because the only thing that follows from a "no" is a new start. `/readyz`: can it take orders now? A machine without a leader can't, and a
  new start would make that worse (D90). A halted or closed market is ready: orders get their answer from the engine.
- **`/metrics`** in the text format of Prometheus, because every such program reads it. It is a hundred lines here, and no library.
- **It needs a key of its own**, `SEQUITUR_METRICS_KEY`. The operator's key opens it, too, but it also stops the market, so it has no business in the files of another program. Without a key set there is no way in with less.
- **Nothing about anybody.** No number is about one trader, and no label has a name, a pseudonym, an address or an order in it. The labels are lists that are known before. What a request brings along is never one: an address that nobody
  knows counts as "other". Otherwise whoever makes up addresses could fill the memory.
- **They answer under every host name**, because a balancer calls a server by its address. That is no way in for a page of another site: the first two say nothing secret, and no page can send the key of the third.
- **It is outside of everything that decides.** The market tells about an event when it is in the log and applied, and the times of the disk are taken around the file system. The engine does not know that somebody counts, no number is in
  the log or the state, and a replay is what it was.
- **What a machine measures it forgets at its end.** The numbers are for now; the log is for what has been.

| Rejected | Why |
|---|---|
| One address for both questions | a watcher that starts a machine again because the cluster has no leader takes the last witness away |
| `/healthz` as a third name | it means one or the other, depending on whom one asks |
| Not ready in a halt | then nobody could cancel their orders, which is what a halt leaves open |
| The client library of Prometheus | the first dependency at runtime, for counting and for printing |
| The metrics for everybody, or for this computer only | how much is traded is for traders. And behind a proxy every request comes from this computer |
| Numbers for each trader | a new line for everybody who comes, and private |

## D94 - Cancel on disconnect (extends D75, D83, D88 and D91)
D88 has left this out, because a request over HTTP has no connection that means "I am here". That is still so. But a trader whose program has crashed can't cancel their orders, and nobody else does it for them.

- **The trader has to ask for it, and it is off until then.** A timer that is on for everybody would take away the orders of people whose phone sleeps. Traders can set it only for themselves, from 10 to 600 seconds.
- **Every request with the trader's token is a sign of life**, when it comes in. The moment when a long question gets its answer is none: the trader may be gone by then. It does not matter which of their programs has sent it.
- **What the server sends is a `CancelAll` in the trader's name**, through the same door as their own commands. So it can do nothing that the trader could not do, it has its place in the log, the engine and the replay know nothing new, and there is no
  new kind of event. A `ref` that begins with `disconnected-` says why it is there. In the part of an auction in which the trader can't cancel, the server can't do it either: that rule (D42) is there so that nobody can show an order and
  take it away, and being "gone" at the right moment would be a way around it.
- **That a trader wants it is in `names.key`**, as a line of its own, and not in the log: it is nobody else's business. It is written before the trader gets the answer, so a crash does not forget it. In a cluster it goes through the journal like a new name, and
  the trader gets the answer when two disks have it. A name without a command in the log can still go to somebody else after a restart (D75), but not the timer: it belongs to the claim.
- **Only one counts: the leader.** The others tell it whom they have heard, and how long ago. It waits two seconds more, because it hears that a little later. A leader that can confirm nothing does not count.
- **A server that begins to count gives everybody their whole time.** After a start, or as a new leader, it does not know who was heard before. So orders can stay longer than asked for, but are never cancelled for somebody who was there.
- **Its own standstill does not count.** If the computer sleeps or the program hangs, it could hear nobody. In each second the clock goes on by two seconds at the most, and it is not the time of day, which somebody may set.
- **It does nothing if there is nothing to do.** Without an open order nothing is written, and as long as one cancel is on its way there is no second one.

| Rejected | Why |
|---|---|
| To cancel when the connection ends | there is none that lasts: the page asks again and again, and a proxy or a phone ends a connection when it wants |
| Exactly as many seconds as the trader has said | in a cluster the last sign of life may still be on its way to the leader, and then somebody who is there would lose their orders |
| An event "the timer is on" | everybody would know who is careful, every engine would have to read it, and it changes nothing in the book |
| An `OperatorCancel` for the trader | it would work where the trader can't cancel, and it would look as if a person had done it |
| To cancel at once when the trader signs out | the page can't know if other windows of the trader are still there; and whoever wants that has a button for it |
| The setting only in memory | it would be off after a restart without anybody saying so, and the trader would think that it is on |

## D95 - A name can have a password (extends D75, D76, D77 and D91)
Whoever took a name could prove it only with the token in their browser. On another computer, or after 30 days, only the operator could help, and on a computer that others use too, the token stayed behind. D75 had no passwords, because there
was nothing worth them. That was a choice for a demo, and not for a market that somebody comes back to.

- **A password belongs to a name, and it is the trader's choice** unless the operator says otherwise. Everybody who had a name before keeps it as it was. So nothing that worked stops working, and whoever only wants to look does not have to
  make up a password for it.
- **It only gives out tokens.** Everything behind that is as before: what a token is good for, how it is renewed, how it is taken back. There is one way to be somebody, and passwords are one more way to get there.
- **scrypt, with N=2^15, r=8, p=3**, one of the settings that OWASP names as equal. It is part of Node in every version that this program runs on, so there is no new dependency, and three machines with different versions can read the same
  records. Argon2id is the first choice of OWASP, but came to Node only during version 24. The setting is in each record, so another one can follow without anybody setting a new password.
- **15 characters and no rules about which ones**, as NIST SP 800-63B-4 wants it where a password is the only proof.
- **The record is in the line of the claim** (`names.key`). A new password is a new claim, so it ends all tokens, and both are on the disk with the same line or not at all.
- **Hashing takes place in another thread, one after the other, with a short line.** Each needs as much time as many orders do, and whoever sends passwords must not be able to stop the market or fill the memory.
- **Wrong passwords are counted for each name, from wherever they come, and they slow down, but do not lock.** With a lock everybody who knows a name could shut its owner out for good. NIST wants an end after 100 wrong ones; here
  it goes on with one a minute, because nobody but the operator could open such a lock again.
- **The machine that is asked checks the password itself.** It has the record. A new one goes through the leader and the journal like every change of a claim.
- **Only one change of a claim at a time.** With three machines there is a moment in which a change is written down and not confirmed yet, and in it the old token is still good. Whoever had stolen one could use this moment to make a new claim behind the
  operator's, and be in again. That was so before passwords, too. Now the second one is refused until the first one counts.
- **When the operator revokes a trader's tokens, the password goes as well.** The reason is that somebody has to stay out, or has forgotten the password. In both cases the old one is in the way.
- **No password over plain HTTP** from another computer. The tokens there can be stolen, too, but they are worth nothing anywhere else.

| Rejected | Why |
|---|---|
| Every name needs a password | whoever has a name would be shut out by an update; and it is the operator's decision (`--accounts`) |
| Argon2id, and scrypt where it is missing | two ways that both have to be right, and a machine with an older Node could not check what a newer one has written |
| A list of the sessions of each trader | the server would have to write something for every sign-in, and look it up for every request. What it would give is the end of one session without the others |
| Cookies | then pages of other sites could send requests in somebody's name, and there would have to be something against that |
| A reset by e-mail | an address is one more secret about people, and there is no mail server here |
| To check passwords in a list of stolen ones | a large file that gets old, or a question to a stranger |
| Passwords in the log | everybody reads the log |

## D96 - Public market data: what everybody may see (extends D43, D58, D76 and D91)
Without a name there was nothing to see on a server but the status, or with `--public-log` everything: every order, every change, everything that was refused, and which of it comes from the same trader. A market shows its prices to everybody, and
that much only to nobody.

- **It is put together from what is public, and not the log with something left out.** The type `PublicData` is the list. Whoever adds a field to the log later does not have to think of it here; nothing gets out by being forgotten.
- **All lots at a price, and not the orders.** The same as in the L2 feed (D43): no order number, and not how many orders there are.
- **Nothing about what is not public, also not that there was something.** So it has no event numbers: with them one could see for each change how many
  commands came before it that did nothing. (How many events there are in all is in the status, which every page needs before it has a name.) `at` counts the changes of this answer, and begins with
  a random number, so that it says nothing about the time before, and nobody waits for the next number of a server that was started again.
- **It is made anew every quarter of a second at most.** That is often enough for eyes, it costs the same for one reader or 300, and nobody without a name can watch every single step of the others.
- **An answer has everything in it**, and not only what has changed. So nobody can miss a piece, and there is nothing to put together. With 20 prices and 50 trades it is small.
- **The trades since the start.** The ones before are in the log, and to look for them there would cost every start something. The last price is known also after a start.
- **Off by default**, like the log. Somebody who runs a server for their friends does not want to show it to everybody because of an update.

| Rejected | Why |
|---|---|
| The log without the participants | orders, their numbers and their times would still say who is who after a while, and a replay would not work with it |
| The messages of the L2 feed, one by one | they have the number of the event in them; whoever comes later needs a picture of the market first, and has to notice gaps; and a slow reader needs all of them |
| Server-sent events or a WebSocket | the long poll is there, with its limits and its tests, and a reader who wants the newest state needs no more |
| On by default if everybody can take a name anyway | then the switch for names would silently decide about this, too |
| CORS headers for pages of other sites | nobody has asked for it, and "no other site may read an answer" is a sentence without exceptions as long as there is none |

## D97 - A hash chain over the log shows whether somebody has changed it (extends D38, D41, D63 and D66)
The checksum of a record finds a flipped bit. It is no protection against somebody who changes a quantity and computes the new checksum with one line of code. The start then opened the market with that log, even if an event was missing, if two had
changed places, or if there was one more.

- **A head is the SHA-256 of the log up to an event.** SHA-256 works through its input piece by piece, and each step takes the result of the one before. So a head stands for everything before it, in this order. That is what a chain of hashes from
  record to record gives, too.
- **It is not in the records but in a file next to the log**, `log.chain`. The format of the log stays v3. Older logs get heads for all of their events, older versions, the OCaml engine and every page can read the log as before, and
  the machines of a cluster write the same bytes. And a head can be worked out with `head` and `sha256sum`, so nobody has to believe this program.
- **A head after every hundredth event, after a second without one, and at every stop.** More of them would not make it safer: each one stands for all events before it. How many there are only says how exactly the place can be named, and how many events have none when the process is killed.
- **It is never ahead of the disk.** A head is only written when the log is flushed up to there, and orders no fsync of its own. So a power cut can take heads away, but never leave one that the log does not have. That is what makes it
  possible to refuse without a doubt. The simulator checks it with power cuts, failed fsyncs and flipped bits.
- **A line that can't be read is passed over.** After a power cut the end of this file can be anything. The heads around it say the same, so nothing is lost. A line has a checksum, so that a mistake of the disk in this file is not taken for a change of the log.
- **A clean stop is written down.** Otherwise somebody could add events to a market that is off: a start would take them for the ones that came in after the last head.
- **A changed log is refused, and `--accept-loss` does not help.** That is for events that are gone. Here all of them are there, and some are wrong. Whoever wants to go on has to take the chain away by hand.
- **It has no key, and says so.** The program has to be able to write heads, so whoever has its rights can do it too. What is out of their reach is a head that is somewhere else. The server prints one for that at every start and stop, and `npm run chain` compares.

| Rejected | Why |
|---|---|
| A hash of the previous record in every record | the same protection and no more: whoever can change one record can also compute all that follow. It needs a new format of the log, which older versions, the other engine and every reader have to learn, and old events would have none |
| A head for each block of events, made from the head before it and the block | a head would depend on where the blocks begin. Two machines with the same log would have different ones, and nobody could work one out from the log alone |
| An HMAC, or a signature | the key would be in the same folder, or in the memory of the same process. It would look stronger than it is |
| To put the head into the snapshots | they are deleted now and then, and a market can do without them |
| To send heads to somebody else, for example a public log | a service that has to be there, and somebody who has to look. The line that is printed can go anywhere |
| A Merkle tree | it can prove that one event is in the log without showing the others. Here everybody has the whole log |

## D98 - Orders that arrive at the same moment can share one fsync (extends D39 and D63)
With `per-event` every order has an fsync of its own, and the process stands still while it runs. On a disk that needs a few milliseconds for it, that is the limit of the whole server, and not the matching
([measured](docs/development.md#one-measurement)). `--durability group` lets all commands that wait at the same moment share one.

- **Nothing is confirmed earlier.** The commands of a group are checked, written and applied one after the other, then comes the fsync, and only then does anybody get an answer or news. All of it is one piece of work without a pause, so
  no other request can see the state in between. If the fsync fails, nobody of the group gets a yes, and the exchange stops (D39).
- **No timer.** A command that comes alone does not wait for others. While one fsync runs, the next requests pile up by themselves, and they are the next group. At most 1,000 commands are in one.
- **The log is the same.** The same commands give the same bytes as with `per-event`, so replay, recovery, the OCaml engine and the hash chain do not know the difference.
- **What came first stays first.** Whatever else changes a trader (new tokens, a password, the timer) first writes the group that waits. So an order can't get into the log after its trader has taken back the token that it came with.
- **It is off by default, because of what a power cut can leave.** With one record at a time, an unfinished write is easy to know, and recovery cuts it off without asking (D63). A group is a longer write. If its end is missing, that is still
  so. But some file systems can keep a later sector and lose an earlier one, or leave more zeros than one record has. Recovery can't tell that from damage, so it refuses, and the operator has to say `--accept-loss`. No confirmed order is
  lost by that, but the market does not open by itself. The rule of D63 stays as it is: a wrong alarm costs a question, a wrong cut costs events.

| Rejected | Why |
|---|---|
| To take every unfinished group for the end of the log | a wiped piece of confirmed events would look the same, and would be cut off without a word |
| To wait a moment for more orders | every order would be slower when there is little to do |
| `batch:N` for this | it confirms orders before they are on the disk |
| The same in a cluster | the leader writes its journal and its log, and two machines have to agree. That needs a design of its own |
