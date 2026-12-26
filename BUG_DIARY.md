# Bug diary

Three kinds of entries, always labelled:
- **REAL** - a bug in the code, found by a test or by mutation testing: counterexample, root cause, fix,
  and the test that now covers it.
- **PLANTED** - a bug put in on purpose (on a throwaway branch that is never merged) to check that the
  tests catch it. Not a bug in the code. Each entry says what was changed, which tests caught it, the
  minimal command sequence (shrunk by fast-check), and the fix (= revert).
- **TEST GAP** - the code was right, but a test could not have noticed if it were not.

How to add an entry when a property fails:
1. Copy the "Minimal command sequence" and the `PROP_SEED=... PROP_PATH=...` line from the failure.
2. Reproduce: `PROP_SEED=<seed> PROP_PATH=<path> npm run test:prop`
3. Write: counterexample - root cause - fix - which test now covers it.

When the simulator fails, it prints the shrunk steps and the command that runs the same seed again.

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

## B3 to B7: found by the simulator

The first run of `npm run sim`, on the code as it was then, failed on most seeds. The five causes below
were fixed one at a time, with a run after each fix. Every sequence is the shrunk list for one seed. To see a
bug again, undo its fix and run `npm run sim -- --seed <seed> --trace` (for B7 also leave `detailsHash` out of the
file: it makes the file longer, and then the bit is flipped in another place). All five were also reproduced by
hand on that code, without the simulator. The Crash test page of the web app can undo the fixes of B4, B5 and B6.

### B3 - REAL: the exchange went on working after a failed fsync
- **Sequence** (seed 9): `make fsync number 3 from now fail`, `snapshot`, then any command is accepted.
- **Effect**: the failed command's record is already in the log, but the engine never applied it. The next
  command gets the same seq again. It is acknowledged, but recovery stops at the second record with that
  seq: the acknowledged event is lost and the failed one is applied in its place.
- **Root cause**: "a failed fsync stops the exchange" (D39) was only a rule for the caller. `submit` threw,
  but nothing remembered it.
- **Fix**: `DurableExchange.unlessStopped()`: after any error `submit`, `snapshot` and `flush` refuse.
- **Covered by**: `test/storage/durability.test.ts` > "after a failed fsync the exchange refuses everything
  until it is reopened".

### B4 - REAL: a snapshot from a cut-off history came back and gave a wrong state
- **Sequence** (seed 33 and by hand): two events and a snapshot at seq 2; a flipped bit in the first log
  record; restart (the log is cut to 0 events, the snapshot is skipped as "beyond the log"); two different
  events; restart. The log now has 2 events again, so the old snapshot 2 was accepted.
- **Effect**: recovery returned the state of the old events. Its hash was valid, so nothing looked wrong.
- **Root cause**: `recover()` skipped such a snapshot but left it in place. "Not beyond the log" was taken
  to mean "belongs to this log", which stops being true once the log has been cut and has grown again.
- **Fix**: `recover()` renames every snapshot beyond the valid log to `<name>.stale` and fsyncs the directory
  before the exchange goes on.
- **Covered by**: > "a snapshot beyond a cut log is set aside for good, so it can't come back when the log
  has grown past it".

### B5 - REAL: a restart forgot which records were not fsynced yet
- **Sequence** (seed 626): one event with policy `none`, `restart` (the process dies, no power cut): the
  event is recovered; `power cut`: it is gone.
- **Effect**: the reopened exchange answered with events that a power cut could still take away. With
  `batch:N`, more than N-1 acknowledged events could be lost, up to N-1 more for every restart. A snapshot
  could be ahead of the durable log, which is one way into B4 without any damaged data.
- **Root cause**: recovery read records that were only in the operating system's cache. The new
  `FileLogWriter` starts with "nothing to sync", so its next `flush()` did nothing.
- **Fix**: `recover()` always fsyncs the log, not only after cutting it.
- **Covered by**: > "batch(3): events that a restart brought back are durable, so the next power cut loses at
  most 2" and > "a snapshot right after a restart is not ahead of the durable log".

### B6 - REAL: the log file itself could disappear in a power cut
- **Sequence**: the very first fsync fails while the empty log is being created; restart; one event with
  `per-event`; `power cut`. Seed 557 finds the same with only `submit`, `power cut` when the directory is
  never fsynced.
- **Effect**: every acknowledged event is lost, although each one was fsynced.
- **Root cause**: a new file name is durable only after an fsync of its directory. `open()` did that only
  when it created the file. If the creator died in between, the next `open()` found the file and skipped it.
- **Fix**: `recover()` fsyncs the directory every time.
- **Covered by**: > "the log's own name is durable even if the process that created it died before the
  directory fsync".

### B7 - REAL: a snapshot with a damaged owner list was trusted
- **Sequence** (seed 1775): seven commands with fills, `snapshot`, one flipped bit that turns `[10,"P4"]`
  into `[10,"P5"]` in the snapshot's `owners`, restart.
- **Effect**: the state hash matched, but from then on the fills of order 10 were booked on participant
  `P5`, so positions and risk limits were wrong.
- **Root cause**: `owners` and `filled` are not part of the state hash, and D40 wrongly said they can't
  change results. The risk gate reads the owner of every filled maker.
- **Fix**: snapshots carry a `detailsHash` over both lists (D50).
- **Covered by**: > "a snapshot with a changed owner or filled quantity is rejected; an unknown field is
  rejected".

## B8 and B9: found by writing the engine again in OCaml

Both engines gave the same results on random logs with small numbers. These two showed up when the prices and
quantities were near 2^53 - 1, the largest value the log reader accepts. In OCaml whole numbers are exact up to
2^62 - 1; in JavaScript every number is a double, and above 2^53 - 1 not every whole number exists.

### B8 - REAL: an auction with very large orders crashed the engine
- **Counterexample**: at-auction phase, sell 9007199254740989 and 9007199254740990 lots, buy the same two
  quantities, all at one price, then close. Every order is valid.
- **Effect**: `TypeError: Cannot read properties of undefined (reading 'left')`. With other quantities there was no
  crash, but a few lots that should trade stayed in the book, which was then crossed after the uncross.
- **Root cause**: `allocate` was given the total volume and counted it down to 0. The total was a sum above
  2^53 - 1 and had been rounded: up in the first case, so the loop ran past the last order, and down in the other.
- **Fix**: `allocate` pairs orders until one side has nothing left. It needs no total.
- **Covered by**: `test/auction/uncross.test.ts` > "U10. lots are paired exactly also when their total is above
  2^53 - 1, where numbers are rounded".

### B9 - REAL: the auction's price band was off by one for very large reference prices
- **Counterexample** (shrunk by fast-check): reference price 2999046611748019, band 3 %.
- **Effect**: one end of the band is one tick too low or too high, so a limit order there is wrongly accepted or
  refused.
- **Root cause**: `bandFor` multiplied first and divided then, and the product was above 2^53 - 1. For reference
  prices below about 4.5 * 10^13 the product is exact; old logs with such prices replay as before.
- **Fix**: the percentage is taken in two exact parts, and the upper end is never above the largest price.
- **Covered by**: `test/auction/rules.test.ts` > "the band is exact for every reference price and ends at the largest
  price that exists".

## B10 - REAL: the LOBSTER reader refused times with more than 9 decimals
- **Found by**: the first run on a real file (D56).
- **Counterexample**: a time like `34200.100000000004` (this number is invented).
- **Effect**: the row was reported as unreadable and left out, so the rebuilt book differed there and the run
  stopped, in the first hour of trading.
- **Root cause**: the description of the format goes down to nanoseconds, so the reader allowed 9 decimals. A few
  timestamps in the file have more. They look like what is left when a program keeps the time as a float.
- **Why no test had noticed**: the writer that makes the test files followed the same description.
- **Fix**: `parseTime()` rounds to the nearest nanosecond, with whole numbers only. The writer of the test files now
  gives every second row such a time.
- **Covered by**: `test/adapters/lobster.test.ts` > "a time with more than 9 decimals is rounded to the nearest
  nanosecond" and `test/adapters/lobster.prop.test.ts` > "a time that a program kept as a float still gives the
  exact nanosecond".

## B11 - REAL: recovery deleted the events of a newer version
- **Found by**: trying the next field of the log on a copy, and then opening that log with the version before it.
- **Counterexample**: a log of ten events, where the records from the fifth on have one more field, each with the right
  checksum. The older version opened it, kept four events and cut the file there.
- **Effect**: whoever goes back to an older version loses everything from the first such record on.
- **Root cause**: recovery knew two kinds of records, good and damaged. A record that the reader does not know was
  damaged to it, although its checksum said that it is exactly what somebody wrote.
- **Fix**: the scan says when it stopped at a record with the right checksum. Recovery then throws and changes no file
  (D59). Versions from before this fix still cut such a log.
- **Covered by**: `test/storage/durability.test.ts` > "recovery refuses it and changes no file, whatever is new about
  the record" and > "recovery refuses only a whole record that it does not know, and then it changes nothing (D59)".

## B12 - REAL: a double click on Buy gave two orders
- **Found by**: clicking twice, as fast as a normal double click, in a browser that was connected to the live server.
- **Effect**: two orders in the market. Every click is a command of its own, so the ref of D59 does not help.
- **Root cause**: the button was only closed while a request was on its way. On the same computer the answer comes back
  before the second half of the double click.
- **Fix**: after a click the page sends no other command for half a second, with or without a server (D60).
- **Covered by**: tried in a browser: a double click, and Enter twice, are one order; two clicks with a pause are two. There
  is no test in this repository, because browser tests would need another development dependency.

## B13 - REAL: a page that was older than its server asked for the whole log, over and over
- **Found by**: leaving a page open, putting a newer server in the place of the old one, and counting the requests.
- **Effect**: the page could not read the new kind of line, started again with an empty copy, came to the same line, and so on
  without a pause, for as long as it was open.
- **Root cause**: "this copy can't go on" was always answered with a new copy. That helps if the server has another log now,
  but not if the page is what does not fit.
- **Fix**: if the second copy fails at the same event, the page stops and asks to be loaded again (D60).
- **Covered by**: tried in a browser with a log that this version can't read: no further request, the reason is shown, and
  loading the page again helps. There is no test in this repository, for the same reason.

## B14 - REAL: one damaged record deleted every good record behind it
- **Found by**: flipping one bit in a log with many records and snapshots, starting the server, and comparing the files.
- **Counterexample**: 1000 confirmed events, one bit of record 10 flips. The next start kept 9 events and cut 990 undamaged ones
  out of the file, without a copy. The newest snapshot still had the whole state and was set aside. The server printed
  "9 events recovered" and went on with event 10. The same with a log that had lost its end or was gone: the snapshots proved
  that there had been more events, and nobody was told. A log that some tool had saved with Windows line ends was emptied.
- **Root cause**: recovery took everything behind the first bad record for the unfinished end that a crash leaves. But every
  record is durable before the next one is written, so a good record behind a bad one proves that the bad one was
  complete once. The simulator and the TLA+ model excused all records behind a damaged one, so neither could find it.
- **Fix**: recovery tells an unfinished write from damage. It refuses a damaged log and changes nothing, and what it cuts off
  otherwise it copies first (D63). In the simulator and in the model a damaged record now excuses only itself.
- **Covered by**: `test/storage/damage.test.ts` > "one flipped bit, whichever it is, never costs an event without the operator's
  word", `test/cli/programs.test.ts` > "is refused by every program", and `npm run tla -- --skip refuse-damage`, which
  prints this story.

## B15 - REAL: a second accident destroyed what the first one had left
- **Found by**: doing it twice.
- **Counterexample**: a loss at record 1, new events, a snapshot after event 10, and a loss at record 1 again. The second
  `snap-000000000010.json.stale` took the place of the first one, the only copy of those events' effect.
- **Root cause**: `rename` replaces a file that has the new name already.
- **Fix**: a file that is set aside gets a name that is free (D63).
- **Covered by**: `test/storage/damage.test.ts` > "a second accident at the same place does not replace what was kept in the
  first one".

## B16 - REAL: the state of one history with the events of another
- **Found by**: asking what happens if somebody does the right thing after an accident and puts a good copy of the log back.
- **Counterexample**: a loss is accepted, the market goes on and writes a snapshot after event 16, and then the old log with all
  its 1000 events is put back. Recovery started from the snapshot, which belongs to the new history, and applied events 17 to
  1000 of the old one. Nothing was wrong with any file, so nobody was told.
- **Root cause**: a snapshot only said after which event it was made, not after which events. B4 was about the same confusion.
- **Fix**: a snapshot has a checksum over the log that it was made from (D63).
- **Covered by**: `test/storage/damage.test.ts` > "a snapshot of another history is not used, although it is whole and not ahead: the
  state is the one of the log".

## B17 - REAL: two programs could have the same market open
- **Found by**: starting a second server through a symbolic link, with another `TMPDIR`, through a mount, and in other namespaces.
- **Counterexample**: both servers ran and confirmed orders. The log had every number twice, and the next start kept the events
  before the first double one. `recover` did not even ask: it worked on the files of a running server, and in a long loop it once
  cut off what that server was just writing.
- **Root cause**: the lock was made from the text of the path and lay in the folder for temporary files.
- **Fix**: a lock of the operating system on a file in the directory, for every program that may change a market (D64).
- **Covered by**: `test/server/lock.test.ts` > "another name for the directory does not help, and neither does another place for
  temporary files (B17)" and `test/cli/programs.test.ts` > "while a server runs, no other program gets its market, not even through
  a link; after a kill the next one does".

## B18 - REAL: after a crash two servers could take the old lock over together
- **Found by**: killing a server and starting two at the same moment, many times.
- **Root cause**: a killed server leaves its socket file behind. Both found it, both saw that nobody answers, and the second one
  deleted the fresh socket file of the first one. Every lock that has to be cleaned up has this problem.
- **Fix**: the new lock is never cleaned up (D64). The first version of the fix still went for the old address before the new
  lock. Then only one server got the market, but the other one took the address with it when it gave up, and an older version
  could have started next to the first one. Now only whoever has the lock goes for the address.
- **Covered by**: `test/server/lock.test.ts` > "if two servers start at the same moment after one was killed, one of them gets the
  market (B18)".

## B19 - REAL: a server whose log was deleted went on in an empty file
- **Found by**: deleting `log.ndjson` while the server runs, and placing one more order.
- **Effect**: the order was confirmed as event 11 and was the only one in the new file. The next start found no market.
- **Root cause**: the file was opened for every record with a flag that makes it if it is not there.
- **Fix**: the writer never makes the file, and it writes only if the file is exactly as long as it left it (D64).
- **Covered by**: `test/storage/nodeFs.test.ts` > "a server whose log is deleted or changed stops at the next command, and does not
  write to it (B19)".

## B20 - REAL: the copy of a cut-off end was trusted before its name was on the disk
A bug in the first version of the fix for B14. It was found before that was committed.
- **Found by**: `npm run sim -- --seeds 500`, seed 16, with the new check that a power cut can't take away what recovery has cut off.
- **Shrunk steps**: a damaged record, an accepted loss whose fsync of the directory fails, and another try that is cut short, too.
- **Root cause**: the second try found the copy that the first one had made, and did not make another one. But the name of the
  file was not durable yet. The log was cut, and a power cut at that moment would have taken the only copy.
- **Fix**: a copy that is there already is fsynced again, with its directory, before the log is cut.
- **Covered by**: `test/storage/damage.test.ts` > "no byte is ever gone, and the next recovery comes to the same end", which stops a
  recovery before every single step, and `npm run tla -- --skip fsync-kept-end`.

## B21 - REAL: a program that was told to write a new file emptied the log of a market
- **Found by**: reading every place that makes a file, at the end of the work on B14 to B20.
- **Counterexample**: `npm run simulate -- --out data/market/log.ndjson`, for example by a completed file name, or the same with
  `--checkpoints-out`. The log was empty before the first new record was written, also while a server had the market open.
- **Root cause**: these files are written from their beginning, whatever they are. Nobody had asked if it can be a market.
- **Fix**: both options refuse a file with the name `log.ndjson` that is there.
- **Covered by**: `test/cli/programs.test.ts` > "no program empties the log of a market because it was told to write to that file".

## B22 - REAL: one event with very many outputs stopped the market, and every later start
- **Found by**: reading what the engine does between the log and its answer, and then trying it with large books. The random
  tests never had more than a few dozen outputs in one event.
- **Counterexample**: more resting sell orders than a call can have arguments (about 125,000 in Node), then one market order that
  takes all of them. `RangeError: Maximum call stack size exceeded`, after the command was logged. From then on the server,
  `recover` and `replay` failed at this record. The same with an order that cancels as many of its own trader (D30), with the
  end of an auction, and with an auction that has to choose between as many prices.
- **Root cause**: `m.outputs.push(...outputs)` in the engine and `Math.max(...)` in the auction. Every item becomes an argument, and
  all arguments of a call have to fit on the stack.
- **Fix**: loops (D65).
- **Covered by**: `test/engine/largeEvents.test.ts`, and `test/spread.test.ts` for the next one who writes such a line.

## B23 - REAL: the OCaml engine needed all memory to write down a book with many prices
- **Found by**: comparing both engines on the large events of B22. The kernel killed `replay.exe`.
- **Counterexample**: an auction with 40,000 different prices. Nothing was wrong with the result of a smaller one.
- **Root cause**: `Canonical.levels` divided all orders that were left into those of the best price and the others, for every price
  again. Time and memory grew with the square of the number of prices.
- **Fix**: orders with the same price are next to each other, so one walk over them is enough.
- **Covered by**: the large events in `npm run ocaml:diff`.

## B24 - REAL: a market with a long log could not be opened any more
- **Found by**: making longer and longer logs and opening them.
- **Counterexample**: about 3.4 million ordinary events. `Cannot create a string longer than 0x1fffffe8 characters`, from the server
  and from `recover`, with any amount of memory. Nothing was wrong with the file, and the running server had written it without
  a problem: only the next start failed.
- **Root cause**: the log was read as one string. Before that limit the string, the list of its lines and the list of all events
  were in memory at the same time, which needed gigabytes.
- **Fix**: the log is read piece by piece, and the engine follows (D66). The server has only the newest lines in memory (D67).
- **Covered by**: `test/storage/logFile.test.ts` (the same result as reading it at once, wherever the pieces end),
  `test/storage/streaming.test.ts` and `test/server/history.test.ts`.

## B25 - REAL: after 2^24 orders the next one would have stopped the market for good
- **Found by**: asking after B22 and B24 what else can only grow, and trying it: a book that gets one order after the other.
- **Counterexample**: order number 16,777,217. `RangeError: Map maximum size exceeded`, after the command was logged. So every later start
  would have failed at the same record.
- **Root cause**: the ids that were ever used were the keys of one Map. (The refs of the server were, too.)
- **Fix**: blocks of neighbouring ids in arrays, and a list of small Maps for the refs (D68).
- **Covered by**: `test/book/owners.test.ts` (the same answers as a Map), `test/server/growth.test.ts`.

## B26 - REAL: the position limit kept traders from coming back within it, in both engines
- **Found by**: a third engine that was written from the sentences in DECISIONS.md and not from the code.
- **Counterexample**: a position of -10, then the limit is lowered to 5, then a buy of 2: refused, "risk: position limit". By D32 it has
  to be accepted: -10 + 2 <= 5.
- **Root cause**: `Math.abs(worst) > limit` for both sides. The OCaml engine had the same, because the same person had read the rule in the
  same way, so `npm run ocaml:diff` was green. No test asked if a refusal was right: all of them only asked if what was accepted was
  within the limits. They also passed with the rule corrected.
- **Fix**: one side for each order (D70), and a market with old answers is not opened without a word.
- **Covered by**: `test/risk/riskGate.test.ts` (R9, and every position, order and rest around a limit), `test/storage/otherRules.test.ts`
  with a market of the old version.

## B27 - REAL: at the largest limits an order beyond the limit was accepted
- **Found by**: asking after B26 for which numbers the new sum is exact.
- **Counterexample**: limit 2^53 - 1, a position of -(2^53 - 1), open buys of 2^54 - 3 lots, and one more buy of 2: accepted, one lot beyond the
  limit. OCaml refused it.
- **Root cause**: the open lots were added up first. Their sum was above 2^53 and rounded, and only then the position was added.
- **Fix**: begin with the position. The sum then stays exact as long as it is within the limit (D70).
- **Covered by**: `test/risk/riskGate.test.ts` > "is exact at the largest limit, where the open lots alone are more than a number can hold".

## B28 - REAL: an auction with totals above 2^53 could choose the wrong price
- **Found by**: going through every sum in the engine and asking what depends on it if it is rounded.
- **Counterexample**: buys at 101 for 2^53 - 1 and 2 lots; sells at 100 for 2^53 - 1 and 1, and at 101 for 1. At 100 one lot less can trade
  than at 101, so D43 says 101. The engine took 100. OCaml took 101.
- **Root cause**: demand and supply were added up as numbers. 2^53 and 2^53 + 1 are the same number after rounding, so there seemed to be a
  tie. That totals are rounded was known (D54), but not that a decision depends on one. The reference of the auction had the same sums.
- **Fix**: both count in bigints. The volume in the answer is still a number and can be rounded; the price and the trades are not.
- **Covered by**: `test/auction/uncross.test.ts` (U12, and random auctions with orders close to 2^53 - 1).

## B29 - REAL: a position above 2^53 lots was rounded, and could be wrong for ever after
- **Found by**: the review of the numbers after B27 and B28. It was written down as a limitation (D54) until somebody asked what it can do.
- **Counterexample**: alice, without a limit, sells 2^53 - 1 lots three times and buys all of them back but 2. The engine says that she has
  nothing. Then her limit is set to 2, and she may sell 1 more. OCaml says -2 and refuses that, and from the third trade on both
  engines had different state hashes.
- **Root cause**: a position is a JavaScript number, and nothing stopped it from leaving the range where these are exact.
- **Fix**: whoever has no limit has the largest one that can be set, 2^53 - 1, in both engines (D74).
- **Covered by**: `test/risk/riskGate.test.ts` (R10), `test/model/plainMarket.test.ts` (quantities close to 2^53 - 1),
  `test/storage/otherRules.test.ts` with a market of the older version.

## B30 - REAL: profit and average entry were rounded for large trades
- **Found by**: the same review.
- **Counterexample**: 94,906,267 lots bought at 1 and sold at 94,906,268: a profit of 9,007,199,515,875,289, shown as ...288.
- **Root cause**: a price times lots can be above 2^53 long before a position is. The file said "no floats anywhere".
- **Fix**: bigints in `src/projection/positions.ts`. This is a report beside the engine; no decision depended on it.
- **Covered by**: `test/projection/projections.test.ts`.

## B31 - REAL: a stranger could take over a name, and trade as its owner
- **Found by**: a review of the server with one question for every call: what does somebody who is not honest do with it?
- **Counterexample**: Asha takes her name and the server restarts before her first order. Her page goes on with her token, and she orders. Now a stranger
  asks for the name Asha: the stranger gets it, with the same token as hers, and cancels her order.
- **Root cause**: two. After a restart only names with an order were known, and a command did not add its sender to the taken names. And a
  token was an HMAC of the name alone, so whoever got a name got the token of everybody who ever had it.
- **Fix**: D75. A claim in the token, a name is taken as soon as a good token of it comes, and the claim is on the disk before the first command.
- **Covered by**: `test/server/names.test.ts` > "that somebody has used is his, also after a restart: a stranger can't take it, and his old tokens are still
  good (B31)" and > "a power cut at any moment of a first command leaves a name with one owner".

## B32 - REAL: one visitor could take all the names
- **Found by**: an experiment with the running server.
- **Counterexample**: a loop that asks for one name after the other. In less than a second the server is full, and nobody else gets in. With one order for
  each name that is so for ever.
- **Root cause**: names were counted, but not who takes them, and a name that nobody uses was never free again.
- **Fix**: a limit for new names of one client (D76), and names without a command are free after an hour (D75). Many addresses can still fill it; that is
  written down in docs/security.md.
- **Covered by**: `test/server/attacks.test.ts` > "new names: a few at once, then one now and then; others and everybody with a token still get in".

## B33 - REAL: one client could take the memory, the files and the places of the server
- **Found by**: the same experiments: silent connections, a body without an end, questions without reading the answers, 1300 long polls.
- **Counterexamples**: 300 connections that say nothing, on a system that allows 256 open files: the log can't be opened, and the server ends. A body without an
  end is read as long as it comes. 1300 long polls without a token: no trader gets any news any more. 32 clients that load the whole log again and
  again: orders take twenty times as long.
- **Root cause**: only finished requests were limited, and only the ones of a trader. A body that was too long was dropped, but read to its end.
- **Fix**: D76.
- **Covered by**: `test/server/attacks.test.ts` ("one client that takes too much"), `test/cli/serveSafely.test.ts` ("a system that allows few open files").

## B34 - REAL: the page of another site could read a market on this computer
- **Found by**: the same review.
- **Counterexample**: a page of attacker.example lets its name point to 127.0.0.1 after it was loaded. For the browser that is still the same site,
  so it may read `/api/log`, take a name and send orders. The server answered under every name.
- **Root cause**: the server listened on this computer only, and that was taken for a protection.
- **Fix**: a list of host names, and no POST from other origins (D77).
- **Covered by**: `test/server/attacks.test.ts` > "under a name that the server was not told there is nothing, not even the page (DNS rebinding)".

## B35 - REAL: a field that was there twice was taken once, silently
- **Found by**: reading what `JSON.parse` does with it.
- **Counterexample**: `{"type":"NewLimit","side":"Buy","price":100,"qty":1,"qty":77}` was an order for 77. A program in between that looks at the first
  one, for example to check a size, would have seen 1. In the address `after=0&after=1` was taken as well.
- **Fix**: `src/server/strictJson.ts`, and names in the address only once (D77).
- **Covered by**: `test/server/strictJson.test.ts`, `test/server/attacks.test.ts`.

## B36 - REAL: other users of the computer could read the key for the names
- **Found by**: looking at the files of a running server.
- **Counterexample**: `names.key` had the mode 644. With it anybody can make a token for every name, also for the traders of the house, whose commands nobody counts.
- **Root cause**: files were made with the usual rights.
- **Fix**: 0600 and 0700, an old key file is closed at the next start and named, and `--new-names-key` replaces it (D77). A token of the house is good for
  nothing (D75).
- **Covered by**: `test/cli/serveSafely.test.ts` ("what is secret"), `test/server/names.test.ts` > "is never good for the traders of the house or of old logs, even with the right key".

## B37 - REAL: an order waited for seconds when many traders came at the same moment
- **Found by**: a benchmark. One of 120 events needed five seconds to reach everybody. It was always the first one.
- **Counterexample**: 500 pages connect, as after a restart of the server. An order that is sent right then is answered after more than eight seconds.
- **Root cause**: a new trader wakes everybody who waits, so that they see how many there are. With n newcomers that is n times n answers.
- **Fix**: the first ten are told of at once, all others together (D82).
- **Covered by**: `test/server/newcomers.test.ts`.

## B38 - REAL: an answer from before a restart was taken for the answer to a new question
- **Found by**: the simulator of three machines, seed 1223 of an early version.
- **Counterexample**: a follower asks its leader and burns. The empty machine in its place counts its questions from 1 again. The old answer arrives late and has the
  number of the new question.
- **Root cause**: the numbers of questions were only different within one start of the program.
- **Fix**: every start has a random name, and it is part of the number. (With real connections an answer can't get that far. The protocol does not depend on that now.)
- **Covered by**: `test/cluster/member.test.ts`.

## B39 - REAL: a healthy follower went into quarantine because its journal was shorter than the leader's
- **Found by**: the simulator, twice in 20,000 seeds.
- **Counterexample**: a follower wants events from the log of its leader. Meanwhile the leader changes, and the new one has kept more old entries than the follower. The follower did
  not find the first entry of that journal in its own any more, and took that for another history.
- **Fix**: what is older than its own journal is applied, so there is nothing to compare.
- **Covered by**: `test/cluster/member.test.ts`, `test/cluster/simulator.test.ts`.

## B40 - REAL: a healthy old leader went into quarantine after a restart
- **Found by**: the search over all orders of steps, four steps from the start.
- **Counterexample**: machine 1 has an entry that nobody else has, and restarts. Machine 2 leads. Machine 1 asks it for more, and the answer has a newer term. Because of
  that machine 1 forgot from where it had asked, and took "we differ there" for a difference in something committed.
- **Fix**: the answer to the last question is used with the place that was asked for, whatever term it brings.
- **Covered by**: `test/cluster/member.test.ts`, `test/cluster/simulator.test.ts`.

## B41 - REAL: after a change of the leader a trader's token was worthless
- **Found by**: real processes, when the leader was killed while orders came.
- **Counterexample**: Mei signs in at machine 1, which dies before she has sent an order. Her first order goes to machine 3, which accepts her token and tells the new leader "Mei wants
  this". The leader had never seen her token, so it made a new claim to her name, and with that her token was no good.
- **Fix**: the token goes along, and the leader looks at it itself. So a machine can't send orders for a trader who did not sign in, either.
- **Covered by**: `test/cluster/runner.test.ts`, `test/cluster/member.test.ts`.

## B42 - REAL: three machines, and none of them could lead
- **Found by**: the simulator, twice in 20,000 seeds.
- **Counterexample**: machine 3 was far behind and is taking events from the leader. Machine 2 burns, and an empty one takes its place. Then the leader loses its power. After that
  machine 1 has everything, but needs a vote; machine 2 is new and may not vote; and machine 3 refused to, because it was not done. No order was lost, but
  nobody could ever lead again.
- **Root cause**: "does not count" was one question for two things. Such a machine must not lead. But it can vote: everything that it has promised is in its journal.
- **Fix**: it votes.
- **Covered by**: `test/cluster/member.test.ts`.

## B43 - REAL: a whole event at the end of a journal was cut off
- **Found by**: tests for what mutation testing of `src/cluster/journal.ts` had shown.
- **Counterexample**: the last record of a journal is an event, and the last byte of the file, its newline, has become another character. The next start took that for a write
  that a crash had cut short, and dropped the event. This machine may have told the leader that it has it.
- **Root cause**: behind a whole record something else than a newline means damage. The end of the record was looked for behind the first checksum in the line, but an event has
  a checksum of its own inside. So only records without an event were recognized. The test with every changed bit left out this byte, and gave a wrong reason for that.
- **Fix**: the second checksum is tried as well. The journal is refused, as for every other change.
- **Covered by**: `test/cluster/journal.test.ts`.

## B44 - REAL: every question between two machines began with a handshake
- **Found by**: a test that counts connections, after mutation testing of `src/cluster/link.ts` had shown that nothing looked at that.
- **What happened**: connections were meant to be kept and used again. But every question came with a function of its own that gives the key, and Node takes connections with other
  functions for other connections. So none was ever used a second time. All answers were right, only slow: an order needs two or three questions.
- **Fix**: the key belongs to the connections to a machine, and not to a question. Now the limit of connections counts for all questions together, so commands and the questions of the
  protocol have connections of their own. A command that was handed on waits for its confirmation, and that needs the protocol: with one limit for both they could wait for each other.
- **Covered by**: `test/cluster/link.test.ts`.

## B45 - REAL: the price of an old trade stayed beside the chart
- **Found by**: a look at the page after two browser windows had traded with each other. In its development mode React says it, too.
- **Counterexample**: three trades at 99, then one at 100. Beside the chart were 100 and 99, but also 99 two more times, at the place of another price. After four more trades they
  were still there.
- **Root cause**: the page writes the highest, the middle and the lowest price beside the chart, and the price is the key of each. If all trades had one price, or two prices beside
  each other, some of the keys were the same. React needs different keys: otherwise it can leave old elements on the page. The trades and the book were right.
- **Fix**: every price is there once.
- **Covered by**: `test/web/priceLabels.test.ts`.

## B46 - REAL: lots that were filled while an amend was on its way were traded a second time
- **Found by**: comparing D29 with what FIX, OUCH and CME say about the same field. No test had noticed it, because all of them ask if the code does what D29 says. It did.
- **Counterexample**: `buy(#1, 100, 10)`. Its sender sends an amend to 8, and `sell(#2, 100, 5)` arrives first. Then 8 are left, and in the end the sender has bought 13. With both requests on their way
  at the same time to a running server this happened whenever the fill came first. On the page it was worse. Whoever changed only the price sent the old quantity as well, if something had been
  filled since the form was opened: 4 of 10 were filled, the trader changed 100 to 101, and in the end had 14.
- **Root cause**: the quantity said what should be left. What that means depends on how much is filled when the amend arrives, and its sender can't know that. D29 had the right worry and the
  wrong answer. The page compared what was in the form with the order as it was by then, and not with what it had shown.
- **Fix**: an amend names the whole order, with what it has filled (D87). The page sends only what was changed.
- **Why the model did not show it**: in `spec/Matching.tla` a command counts in the moment in which it is sent. `spec/Amend.tla` has the way between the two. With the old rule TLC finds a trader
  who gets more than they ever asked for after four steps.
- **Covered by**: `test/stories/amendWhole.stories.test.ts`, `test/server/amend.test.ts`, `test/web/amend.test.ts`, `test/engine/amendWorld.test.ts`.

## B47 - REAL: one program that sends without a pause kept everybody else out, also the operator
- **Found by**: asking if the operator can stop the market when it matters (D88), and trying it with a running server.
- **Counterexample**: one trader's program sends orders without a pause. It may send 5 a second, and the server refuses all others. But of the orders of somebody else, one every 250 ms from another
  address, 34 of 40 were refused as well ("this server gets too many commands"), and the operator had to send the command up to nine times, for eight seconds. A program that sends one and the same
  request again and again did it, too: it counts once, and it was answered before the limit of its sender was asked.
- **Root cause**: a command was first taken from the limit for all traders together, 200 a second, and only then from the one of its sender. What the second one refused had used up the first.
- **Fix**: what is not written to the log is given back. What the operator does does not count at all, and for a trader who cancels all of their orders there is another limit. After it none of the 40 was
  refused, and the operator got through at once.
- **Covered by**: `test/server/halt.test.ts` > "one program that sends without a pause does not use up the limit of all traders, and the operator gets through in any case (B47)" and > "a program that sends the
  same request again and again does not use it up either: it is in the log once, so it counts once (B47)".

## B48 - REAL: a request that had begun before a token was taken back still got in
- **Found by**: looking for a way to shut one trader out for good: revoke their tokens, then cancel their orders. Can anything of theirs come after that?
- **Counterexample**: the trader sends the headers of an order and the first bytes of its body. The operator revokes their tokens. A second later the trader sends the rest, and the order is in the log. A request may take
  20 seconds, so for that long nobody could be sure.
- **Root cause**: the server found out who is asking when the headers were there, and then waited for the body.
- **Fix**: it finds that out when everything has arrived, immediately before the command is taken.
- **Covered by**: `test/server/halt.test.ts` > "a request whose body comes slowly does not outlive the token that it was sent with (B48)".

## B49 - REAL: a program at the operator's own address kept him from stopping it
- **Found by**: reading the way of a halt through the server once more after B47: which limits does it still meet? The first one is for all requests of one address.
- **Counterexample**: somebody tries a program of their own on the computer that also runs the server, or sits behind the same router as the operator. The program asks without a pause on 40
  connections. In 15 seconds and 16 tries the server took no halt from the operator: "too many requests from this address".
- **Root cause**: that limit comes before anybody is looked at, because it is there to protect the server from strangers. But the key of the operator is in the headers, and to compare it costs nothing.
- **Fix**: a request with the right key is not counted. One with a wrong key is, so nobody can try keys faster than before.
- **Covered by**: `test/server/halt.test.ts` > "a program at the operator's own address that asks without a pause does not keep him out either, and a wrong key does not help it (B49)".

## B50 - REAL: with three machines somebody with a stolen token could stay in while the operator revoked it
- **Found by**: asking, for the passwords of D95, what happens if two changes of the same name overtake each other.
- **Counterexample**: the operator revokes the tokens of a trader. The leader writes that down, and until another disk has it, the old tokens are still good. In this moment whoever has stolen one presses
  "Sign out elsewhere". That is a second change, behind the first one. When both count, the operator's new token is worthless and the thief's is good.
- **Root cause**: the leader made the next claim from the one that counts at that moment, and did not look if there was another one on its way.
- **Fix**: while a change of a trader's claim is on its way, a second one is refused with "try again in a moment". By then the stolen token is worthless.
- **Covered by**: `test/server/passwords.test.ts` > "while a new claim is on its way there is no second one: whoever is being put out can't come back with it".

## B51 - REAL: `npm run chain` broke down when it was given a log and not a folder
- **Found by**: running the tests with Node for Windows. Another test had failed there because of the slashes in a path, and that led to the question what this program does with one.
- **Counterexample**: `npm run chain -- data/market/log.ndjson`, as its own usage says. It ended with "ENOTDIR: not a directory" and never looked at the log. On every system, not only on Windows.
- **Root cause**: it asked for the files in what it was given, to find out if that is a folder, and for a file that is an error. And behind that was a second mistake: it looked for the folder of the log by
  the last "/", which a path on Windows does not need to have. Then it would have said that there is no `log.chain`.
- **Why no test had noticed**: one did give it a log, but only looked at the exit code. It wanted 1, for "not the log that was expected", and Node ends with 1 as well when a program breaks down.
- **Fix**: it asks what kind of thing the path is, and Node says what folder a file is in. In the tests a program that breaks down is an error now, whatever exit code was expected.
- **Covered by**: `test/cli/programs.test.ts` > "`chain` takes the folder of a market or the log in it, and finds the heads next to it either way (B51)".

## B52 - REAL: on Windows a new file was written through a link
- **Found by**: asking which of the tests that were skipped on Windows could run there. This one can, and it failed.
- **Counterexample**: `link` is a symbolic link to another file of the same user. The program makes a new file with the name `link`. There was no error, and the other file was empty. If the link leads to nothing,
  a new file came into being in that place.
- **Root cause**: the system refuses that if the program opens the file with O_NOFOLLOW. Node does not have this flag on Windows, and then the program left it out without a word.
- **Why no test had noticed**: it was skipped on Windows together with the ones about modes, with the reason that Windows has no modes. SPEC.md promised it for every system (N69).
- **Fix**: where the flag does not exist the program looks first and refuses a link. Between the look and the opening there is a moment that this does not cover; docs/security.md says so.
- **Covered by**: `test/storage/nodeFs.test.ts` > "a new file never goes through a link, also where the system has no flag for that, as on Windows (B52)", which every system can run, and
  `test/cli/serveSafely.test.ts` > "nothing is written through a link that somebody has put there".

## B53 - REAL: on Windows every program of the same user could open the debugger of the server
- **Found by**: the same question. The test was skipped because "Windows has no SIGUSR1".
- **Counterexample**: `node -e "process._debugProcess(<pid of the server>)"`. Node printed "Debugger listening on ws://127.0.0.1:9229/...". From then on whoever can use this computer, also another user, can
  do everything that the server can: the debugger asks nobody for a key.
- **Root cause**: the program takes the signal away from Node, and on Windows Node does not wait for a signal but for a thread that another program starts in it. A program can't turn that off for itself.
- **Fix**: `npm run serve` starts Node with `--disable-sigusr1`, which closes it on every system. On Linux and macOS the program still takes the signal, so there it does not matter how it is started.
- **What is left**: whoever starts `node dist/cli/serve.js` directly on Windows has to give the flag too. docs/security.md says so.
- **Covered by**: `test/cli/serveSafely.test.ts` > "the debugger does not open when somebody sends its signal ($way)". It takes the flags from `package.json`, and shows with a second program that the
  debugger does open without them.

## B54 - REAL: a machine that stood in line for a connection to another one waited longer than it wanted
- **Found by**: taking the fixed times out of the tests, because a slow computer does not keep to them. The new test lets the commands in front of the line wait for ever, and a few more behind them for less
  than a second. Those did not come back.
- **Counterexample**: two connections, and on both a question that waits three seconds. A third one, behind them, wants its answer in 0.3 seconds. It hears after three that it is too late.
- **Root cause**: the program ends such a question with `destroy`. Node tells that to a question that has a connection. One that still waits for a connection hears it when it gets one.
- **What it could do**: a machine tells the leader once a second whom it has heard (D94), on the same connections as the commands. With 24 commands that got no answer in front of it, that word would have been
  held up for as long as they wait, and none after it was sent. This was read in the code, and never seen in a market. Most of the time it changes nothing: the leader does not count
  who is gone while it can't confirm anything.
- **Why no test had noticed**: there was one, but in it all of them wanted to wait equally long. Then the ones in front are over first, and make room in time.
- **Fix**: whoever asks is told by the program itself when the time is over, or when nobody wants to know it any more, and not by Node.
- **Covered by**: `test/cluster/link.test.ts` > "for questions is there also if many commands wait for their confirmation, and nobody waits longer than he wants".

## T1 - TEST GAP: the property tests never saw more than about 10 commands
Not a bug in the code, but in how it was tested.
- **Found by**: building LOBSTER files from generated runs. A run that was meant to have up to 120 commands
  had 5 on average.
- **Counterexample**: `commandsArb({}, 60)` in a normal property run: the longest of 200 sequences had 10
  commands, although `maxLength` was 60. No generated book ever had a queue of four orders.
- **Root cause**: fast-check keeps arrays short unless told otherwise. `maxLength` only sets the limit; the
  usual length comes from `size`, which is `"small"` by default.
- **Fix**: `size: "max"` on every generator of commands (`test/gen/commands.ts`, the ladder and auction tests).
  All properties were then run with 4000 long sequences each; no bug in the engine came out.
- **Covered by**: `test/gen/commands.test.ts` > "really make long sequences, not only short ones" and > "build
  books with several levels and queues, and trade". Both fail with the old setting.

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
- **Caught by**: many tests, among them the differential property, the invariant property
  (`crossed book`), scenarios 3, 5, 6, 8, 9, 12, 14, 16, market/IOC 7, and the stories at the price boundary.
- **Minimal sequence**: `buy(#1, 96, 1)`, `sell(#2, 96, 1)` -> real: `[Accepted]`, reference:
  `[Accepted, Fill #1 <- #2 1@96]`.
- **Fix**: revert.

## P-d - PLANTED: removeNode leaves the id in byId
- **Changed**: `removeNode()`: removed `this.byId.delete(node.orderId);`.
- **Caught by**: the differential property, the invariants (V8), clone, engine purity, replay, the feed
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

## P-h - PLANTED: recovery trusts a snapshot ahead of the log
- **Changed**: `recover()` in `src/storage/recovery.ts`: `seq <= scan.events.length` -> `seq <= Infinity`, so
  every snapshot is usable.
- **Caught by**: `npm run sim -- --seeds 500`, on many seeds. Reproduced with the printed command
  `npm run sim -- --seed 58 --steps 200 --trace`. Also by `test/sim`, `test/storage` and the older
  fault-injection properties.
- **Shrunk steps** (seed 58, a snapshot after every event): `submit Cancel #86`, `flip a bit of log char 29` ->
  `recovered 1 events, but the log holds 0 good records`.
- **Fix**: revert.

## P-i - PLANTED: the log reader skips the CRC check
- **Changed**: `parseEventLine()` in `src/log/eventLog.ts`: removed the `checksum mismatch` line.
- **Caught by**: `npm run sim -- --seeds 500`. Reproduced with the printed command
  `npm run sim -- --seed 380 --steps 200 --trace` (two runs printed the same trace). Also by `test/sim` and
  the CRC tests in `test/storage/durability.test.ts`.
- **Shrunk steps** (seed 380): `submit NewLimit #91`, `flip a bit of log char 124` ->
  `recovered 1 events, but the log holds 0 good records` (the changed record still parsed, with another
  value in it).
- **Fix**: revert.

All planted bugs were caught. The gaps that mutation testing found are in `docs/mutation-notes.md`.
