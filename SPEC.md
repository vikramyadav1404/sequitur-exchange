# Sequitur specification

One line per rule or invariant, and the test that checks it (`file` > "test name").
`test/spec.test.ts` fails if a row has no test link, if the linked file or test name does not exist,
or if an invariant in `test/support/invariants.ts` is missing from this file.

## Matching rules

| ID | Rule | Checked by |
|---|---|---|
| M1 | Best price first: a better price beats an earlier order (D6) | `test/book/scenarios.test.ts` > "10. a better price beats an earlier order" |
| M2 | FIFO at the same price: the earlier order fills first (D6) | `test/book/scenarios.test.ts` > "8. FIFO at the same price: earlier order fills first" |
| M3 | A partially filled maker keeps its place in the queue (D6) | `test/book/scenarios.test.ts` > "9. a partially filled maker keeps its place in the queue" |
| M4 | Trades happen at the maker's price (D7) | `test/stories/book.stories.test.ts` > "S20. a deep cross trades at each maker's price (price improvement for the taker)" |
| M5 | A taker sweeps levels best price first and stops at its limit | `test/book/scenarios.test.ts` > "7. sweep stops at the taker's limit price" |
| M6 | A limit order crosses exactly at the opposite best price, not one tick away | `test/stories/book.stories.test.ts` > "S12. price boundary: a buy exactly at the best ask crosses, one tick lower does not" |
| M7 | The unfilled rest of a limit order rests at its limit price | `test/book/scenarios.test.ts` > "4. partial fill: taker bigger than maker, remainder rests" |
| M8 | Market and IOC never rest; the unfilled part is Cancelled in the same output list (D10) | `test/book/marketIoc.test.ts` > "5. IOC fills up to its limit, rest is cancelled instead of resting" |
| M9 | A market order on an empty opposite side is Accepted then fully Cancelled (D10) | `test/stories/book.stories.test.ts` > "S4. market buy when the ask side is empty" |
| M10 | Output order of a new order: Accepted, Fill..., Cancelled? (D9) | `test/stories/book.stories.test.ts` > "S1. IOC sweeps two levels, then the rest is cancelled" |
| M11 | FIFO does not depend on the participant | `test/stories/book.stories.test.ts` > "S14. FIFO does not care who sent the order" |
| M12 | The real book gives the same outputs and snapshots as the reference book after every command | `test/book/book.prop.test.ts` > "gives identical outputs and snapshots after every command" |
| M13 | FOK fills its whole qty, or is Accepted then Cancelled with its full qty and the book is unchanged (D27) | `test/stories/fokPostOnly.stories.test.ts` > "K2. FOK that can't fill completely does nothing: Accepted, Cancelled with full qty, book unchanged" |
| M14 | FOK counts only liquidity inside its limit (D27) | `test/stories/fokPostOnly.stories.test.ts` > "K3. FOK counts only levels inside its limit" |
| M15 | A post-only order that would cross on arrival is Rejected "post-only would cross" (D28) | `test/stories/fokPostOnly.stories.test.ts` > "O2. post-only that would cross is rejected and the book is unchanged" |
| M16 | A post-only order that does not cross rests like a limit order (D28) | `test/stories/fokPostOnly.stories.test.ts` > "O1. post-only that does not cross rests like a limit order" |
| M17 | Amend: same price and no more qty keeps the exact queue place (D29) | `test/stories/amendStp.stories.test.ts` > "A1. qty decrease at the same price keeps the queue place" |
| M18 | Amend: more qty loses priority (tail of the same level) (D29) | `test/stories/amendStp.stories.test.ts` > "A2. qty increase loses priority: the order moves to the tail of its level" |
| M19 | Amend: a new price moves the order to the tail of the new level (D29) | `test/stories/amendStp.stories.test.ts` > "A3. a price change moves the order to the tail of the new level" |
| M20 | Amend: an amended order that now crosses trades as a taker first (D29) | `test/stories/amendStp.stories.test.ts` > "A4. an amend that crosses trades first as a taker, then rests the rest at the new price" |
| M21 | Amend in older logs: newQty is the new remaining qty (D29, D87) | `test/stories/amendStp.stories.test.ts` > "A7. newQty is the new REMAINING qty, also after a partial fill" |
| M30 | Amend: newTotalQty is the whole order; what is left is the rest of it, whatever has been filled by then (D87) | `test/stories/amendWhole.stories.test.ts` > "W1. the fill comes first: of 8 lots in all, 5 are filled, so 3 are left" |
| M31 | Amend: it does not matter for the end if a fill comes before the amend or after it (D87) | `test/server/amend.test.ts` > "before the fill, after it, or between two fills: in the end she has what she asked for" |
| M32 | Amend: if so much is filled already, the trades stand and the rest is cancelled (D87) | `test/stories/amendWhole.stories.test.ts` > "W6. fewer lots than are filled already: a trade can't be taken back, but the rest is cancelled" |
| M33 | Amend: a finished order stays finished (D87) | `test/stories/amendWhole.stories.test.ts` > "W8. an order that is filled stays finished, also if the amend asks for more" |
| M34 | Amend: the same one twice changes nothing the second time (D87) | `test/stories/amendWhole.stories.test.ts` > "W10. the same amend twice: the second one changes nothing, whatever has been filled between them" |
| M35 | Any number of requests in any order: from an amend on nobody gets more than it says, or than they had by then (D87) | `test/server/amend.test.ts` > "any number of requests in any order, some of them twice: from an amend on she never gets more than it says, or than she had by then (fixed seeds)" |
| M36 | Lots that DecrementAndCancel takes off are not filled: the order itself gets smaller (D30, D87) | `test/stories/amendWhole.stories.test.ts` > "W13. lots that DecrementAndCancel takes away make the order itself smaller; they are not filled" |
| M22 | Amend: unknown, filled or cancelled ids are Rejected "unknown orderId" (D29) | `test/stories/amendStp.stories.test.ts` > "A6. amend of an unknown, filled or cancelled id is rejected" |
| M23 | Amend: a post-only order stays post-only (an amend that would cross is rejected) (D29) | `test/stories/amendStp.stories.test.ts` > "A8. a post-only order stays post-only: an amend that would cross is rejected, one that doesn't is fine" |
| M24 | STP CancelResting (default): own resting order cancelled, taker walks on (D30) | `test/stories/amendStp.stories.test.ts` > "T1. CancelResting (default): the own resting order is cancelled and the taker keeps walking" |
| M25 | STP CancelAggressing: taker's open qty cancelled, own order stays (D30) | `test/stories/amendStp.stories.test.ts` > "T2. CancelAggressing: the taker's open qty is cancelled; earlier fills stand; the own order stays" |
| M26 | STP CancelBoth: both cancelled (D30) | `test/stories/amendStp.stories.test.ts` > "T3. CancelBoth: both the own resting order and the taker are cancelled" |
| M27 | STP DecrementAndCancel: both lose the smaller qty; the one at 0 is cancelled (D30) | `test/stories/amendStp.stories.test.ts` > "T5. DecrementAndCancel, taker bigger: the own order is cancelled, the taker is reduced and keeps walking" |
| M28 | FOK under STP: own orders never count; a mode that would cut the FOK short kills it (D27, D30) | `test/stories/amendStp.stories.test.ts` > "T8. FOK with CancelAggressing that would meet its own order first is killed and changes nothing" |
| M29 | Legacy (v1) orders never self-match (D30) | `test/stories/amendStp.stories.test.ts` > "T9. orders of the legacy participant (v1 logs) never self-match" |

## Id and participant rules

| ID | Rule | Checked by |
|---|---|---|
| I1 | An id is burned once accepted, also after fill or cancel (D8) | `test/book/scenarios.test.ts` > "15. duplicate id is rejected, even after the first order is gone" |
| I2 | Market and IOC ids are burned too (D8) | `test/book/marketIoc.test.ts` > "8. market and IOC ids are burned too" |
| I3 | Cancel of an id that is not resting is Rejected "unknown orderId" (D8) | `test/book/scenarios.test.ts` > "14. cancel of a fully filled or already cancelled order is rejected" |
| I4 | Cancel returns only the remaining qty (D9) | `test/book/scenarios.test.ts` > "12. cancel after a partial fill reports only the remaining qty" |
| I5 | Accepted and Rejected carry the id of their command (D20) | `test/domain/participants.test.ts` > "Accepted and Rejected carry the order id of their command" |
| I6 | A participant is 1-32 chars of letters, digits, space, _ . - with no space at the ends (D19) | `test/domain/participants.test.ts` > "rejects empty, too long, padded or odd characters" |
| I7 | A resting order keeps its participant, also after a partial fill (D19) | `test/domain/participants.test.ts` > "a resting order keeps its participant, also after a partial fill" |
| I8 | Only live orders (Resting, PartiallyFilled) can be filled or cancelled (D21) | `test/book/lifecycle.test.ts` > "cancel reports what was still resting and what had filled" |
| I9 | Prices, quantities and ids are positive safe integers, built only by validating constructors (D1, D3) | `test/domain/types.test.ts` > "reject zero, negatives, floats, NaN and unsafe integers without throwing" |
| I10 | A rejected post-only does not burn its id; a killed FOK does (D27, D28) | `test/stories/fokPostOnly.stories.test.ts` > "O3. a rejected post-only does not burn its id" |

## Invariants (checked on the real book after every generated command)

| ID | Rule | Checked by |
|---|---|---|
| V1 | not crossed | `test/book/book.prop.test.ts` > "hold after every command" |
| V2 | no empty levels | `test/book/book.prop.test.ts` > "hold after every command" |
| V3 | FIFO: orders in a level are in arrival order (an amend that loses priority arrives again) | `test/book/book.prop.test.ts` > "hold after every command" |
| V4 | market / IOC never rest | `test/book/book.prop.test.ts` > "hold after every command" |
| V5 | a resting order keeps the participant of the command that created it | `test/book/book.prop.test.ts` > "hold after every command" |
| V6 | quantity conservation per order | `test/book/book.prop.test.ts` > "hold after every command" |
| V7 | internal structure | `test/book/book.prop.test.ts` > "hold after every command" |
| V8 | every id in the map points to a live, linked order, and vice versa | `test/book/book.prop.test.ts` > "hold after every command" |
| V9 | a FOK fills exactly its qty, or nothing and leaves the book identical | `test/book/book.prop.test.ts` > "hold after every command" |
| V10 | a post-only order never appears as a taker in a Fill | `test/book/book.prop.test.ts` > "hold after every command" |
| V11 | no Fill has maker and taker of the same participant | `test/book/book.prop.test.ts` > "hold after every command" |
| V12 | an amend that keeps the price and does not add qty keeps the exact queue place | `test/book/book.prop.test.ts` > "hold after every command" |
| V13 | an amend that loses priority rests at the tail of its level | `test/book/book.prop.test.ts` > "hold after every command" |
| V14 | a resting order is PartiallyFilled exactly when it has traded, else Resting | `test/book/book.prop.test.ts` > "hold after every command" |
| V15 | level index: its best level is the first one walked and its size counts every level | `test/book/ladder.prop.test.ts` > "identical outputs and snapshots after every command; invariants hold on the ladder book" |
| V16 | an amend by the whole quantity: what is left is the rest of it, and if there is no rest, the order ends (D87) | `test/book/book.prop.test.ts` > "hold after every command" |
| V17 | the whole order = filled + left, and nobody ever gets more than the whole order (D87) | `test/book/book.prop.test.ts` > "hold after every command" |
| V18 | everybody has a list of his resting orders, and at each price they are in it as they are in the queue (D89) | `test/book/book.prop.test.ts` > "hold after every command" |

## Price-level structure rules (D45)

| ID | Rule | Checked by |
|---|---|---|
| L1 | The tick ladder gives the same outputs and snapshots as the sorted array after every command, and the book invariants hold on it | `test/book/ladder.prop.test.ts` > "identical outputs and snapshots after every command; invariants hold on the ladder book" |
| L2 | The engine reaches the same state hash with either structure | `test/book/ladder.prop.test.ts` > "the engine reaches the same state hash with either structure (risk config included)" |
| L3 | Prices outside the ladder band go to an overflow index and are walked in price order with the band | `test/book/ladder.prop.test.ts` > "ladder: best-first walk merges overflow above the band, the band, and overflow below" |
| L4 | When the best ladder level empties, the next best is found across empty slots; an empty band falls back to the overflow | `test/book/ladder.prop.test.ts` > "ladder: when the best level empties, the next one is found across a gap; empty band falls back to overflow" |
| L5 | Every story and differential test in BOOKS also runs on the real book with a narrow tick ladder | `test/support/builders.ts` > "real (tick ladder)" |
| L6 | The benchmark workload is reproducible from its seed and gives identical outputs on all three books | `test/bench/workload.test.ts` > "the measured stream gives identical outputs on the sorted array, the tick ladder and the reference book" |

## Risk rules (pre-trade gate in front of the book)

| ID | Rule | Checked by |
|---|---|---|
| K1 | Max order qty per participant: default limit, overridden per participant (D32) | `test/risk/risk.test.ts` > "R1. max order qty: the default limit and a per-participant override" |
| K2 | Price collar around the last trade; none before the first trade; market orders not collar-checked (D32) | `test/risk/risk.test.ts` > "R2. price collar around the last trade; no collar before the first trade; market orders are not collar-checked" |
| K3 | Position limit counts open orders as if they filled (D32) | `test/risk/risk.test.ts` > "R3. position limit counts open orders as if they filled" |
| K4 | Only the participant's own open orders count toward its limit | `test/risk/riskGate.test.ts` > "R7. another participant's open orders don't count toward my position limit" |
| K5 | A risk-rejected order burns no id; cancels are never blocked (D32) | `test/risk/risk.test.ts` > "R4. a risk-rejected order burns no id; cancels are never blocked" |
| K6 | Amends are checked: new qty, new price, position (D32) | `test/risk/risk.test.ts` > "R5. amends are checked too: new qty, new price against the collar, and the position" |
| K7 | ConfigSet replaces the whole config and is logged, so replay applies it at the same seq (D33) | `test/risk/risk.test.ts` > "R6. a later ConfigSet replaces the whole config" |
| K8 | No accepted order breaks a limit (property, config set at the start) | `test/risk/risk.test.ts` > "no accepted order breaks a limit (config set once at the start)" |
| K9 | Replay gives the same rejects and the same risk state (property) | `test/risk/risk.test.ts` > "replay gives the same rejects and the same risk state (configs also in the middle)" |
| K10 | The book code has no risk logic | `test/risk/risk.test.ts` > "src/book and src/reference never import or mention the risk gate" |
| K11 | The risk state's canonical form is order-independent (hash format v3, D34) | `test/risk/riskGate.test.ts` > "does not depend on the order overrides were listed in or positions were added in" |
| K12 | A buy is checked against the limit for long positions only, a sell against the one for short ones, for every position around the limit (D32, D70) | `test/risk/riskGate.test.ts` > "is exactly the sentence of D32 for every position, order and rest around the limit" |
| K13 | Whoever is beyond a limit can come back in steps of any size, and gets no further away (D70) | `test/risk/riskGate.test.ts` > "R9. whoever is beyond a limit that was lowered can come back in steps of any size, and get no further away" |
| K14 | An amended order counts with its new lots in place of the old ones (D32, D70) | `test/risk/riskGate.test.ts` > "an amended order counts with its new lots and not with its old ones; one that asks for less can still be too much" |
| K15 | The position limit is exact for every limit up to 2^53 - 1 (D70) | `test/risk/riskGate.test.ts` > "is exact at the largest limit, where the open lots alone are more than a number can hold" |
| K16 | Whoever has no position limit has the largest one, 2^53 - 1, so every position is exact (D74) | `test/risk/riskGate.test.ts` > "R10. without a limit nobody gets beyond 2^53 - 1 lots, so every position stays exact" |
| K17 | The largest quantity of an order is about the whole order, so nobody gets beyond it in steps; the position limit is about what is left (D32, D87) | `test/stories/amendWhole.stories.test.ts` > "E1. the largest quantity of an order is about the whole order, so nobody gets beyond it in steps" |
| K18 | An amend that ends its order is a cancel: no limit, collar or band can refuse it (D32, D87) | `test/stories/amendWhole.stories.test.ts` > "E3. if nothing would be left, no limit is asked: neither the quantity, nor the collar, nor the position" |
| K19 | The check of the position limit looks only at the trader's own orders, however large the book is (D89) | `test/engine/inPlace.test.ts` > "a mass cancel for one participant, and the check of his position limit, look at nobody else's orders, however many there are (D89)" |

## Projection rules (positions and PnL, rebuilt from the log)

| ID | Rule | Checked by |
|---|---|---|
| P1 | Average entry is an exact fraction of the open lots' cost (D35) | `test/projection/projections.test.ts` > "averages the entry of open lots as an exact fraction" |
| P2 | Closing uses FIFO lots; realised PnL is an integer in ticks x lots (D35) | `test/projection/projections.test.ts` > "closes FIFO lots and realises integer PnL" |
| P3 | A position can flip through zero (D35) | `test/projection/projections.test.ts` > "flips from long to short through zero" |
| P4 | The sum of all positions is always zero (property) | `test/projection/projections.test.ts` > "the sum of all positions is always zero" |
| P5 | Replay gives the same positions every time; they match the risk gate's positions (property) | `test/projection/projections.test.ts` > "replay gives the same positions every time, and they match the risk gate's positions" |
| P6 | A rejected duplicate id does not change the id's owner; amend fills count for the amended order's owner | `test/projection/projections.test.ts` > "a rejected duplicate id does not change who owns that id; an amend that trades counts for the amended order's owner" |
| P7 | Profit and average entry are exact, also where a price times lots is above 2^53 | `test/projection/projections.test.ts` > "is exact also where a price times lots is above 2^53 (B30)" |

## Durability and recovery rules

| ID | Rule | Checked by |
|---|---|---|
| D1 | Every v3 record carries a CRC-32 of its text; any changed character is detected (D38) | `test/storage/durability.test.ts` > "any changed character is caught by the checksum or the parser" |
| D2 | The scan of the log finds the longest valid prefix: it stops at a torn, corrupt or out-of-sequence record (D41) | `test/storage/durability.test.ts` > "stops at a torn (partial) record, a corrupt record or a seq gap" |
| D3 | per-event makes each event durable before it is applied; batch(N) every N; none only on flush (D39) | `test/storage/durability.test.ts` > "per-event: every append is durable before it returns" |
| D4 | An fsync error is thrown (fatal), not retried (D39) | `test/storage/durability.test.ts` > "an fsync error is thrown (fatal), not retried" |
| D5 | Snapshots are written temp -> fsync -> rename -> fsync dir; temp files are never used (D40) | `test/storage/durability.test.ts` > "is written as temp -> fsync -> rename -> fsync dir; temp files are never used" |
| D6 | A snapshot that is ahead of the log is never used: the market is refused, and after an accepted loss it is set aside (D41, D63) | `test/storage/durability.test.ts` > "a snapshot ahead of the (cut) log is not trusted" |
| D7 | Recovery = newest valid snapshot + log suffix (D41) | `test/storage/durability.test.ts` > "an intact directory recovers the full state, from the latest snapshot plus the log suffix" |
| D8 | A crash between append and apply: the logged event is applied on recovery | `test/storage/durability.test.ts` > "crash between append and apply: the logged event is applied on recovery" |
| D9 | Cutting the log at every offset recovers exactly the state of a prefix (property) | `test/storage/durability.test.ts` > "truncating the log at every offset recovers exactly the state of a prefix" |
| D10 | Corrupting the log or a snapshot recovers a prefix (property) | `test/storage/durability.test.ts` > "corrupting one character of the log or of a snapshot (seeded offsets) recovers a prefix" |
| D11 | A crash loses at most what the durability policy allows (property) | `test/storage/durability.test.ts` > "a crash loses at most what the durability policy allows" |
| D12 | An end of the log that is one line without its newline never stops a start, whatever it holds (property) | `test/storage/durability.test.ts` > "recovery never throws, whatever bytes the log holds" |
| D13 | After any error the exchange refuses all work until it is reopened (D49) | `test/storage/durability.test.ts` > "after a failed fsync the exchange refuses everything until it is reopened" |
| D14 | Everything recovery returns is durable, so a restart never adds to what a power cut can lose (D49) | `test/storage/durability.test.ts` > "batch(3): events that a restart brought back are durable, so the next power cut loses at most 2" |
| D15 | The log's name is durable before the first event is accepted (D49) | `test/storage/durability.test.ts` > "the log's own name is durable even if the process that created it died before the directory fsync" |
| D16 | After an accepted loss a snapshot beyond the valid log is renamed to .stale and never used again (D49, D63) | `test/storage/durability.test.ts` > "a snapshot beyond a cut log is set aside for good, so it can't come back when the log has grown past it" |
| D17 | A snapshot with changed owners or filled quantities is rejected (D50) | `test/storage/durability.test.ts` > "a snapshot with a changed owner or filled quantity is rejected; an unknown field is rejected" |
| D18 | Snapshots without detailsHash (written before D50) still load | `test/storage/durability.test.ts` > "a snapshot from before D50, without detailsHash, still loads" |
| D19 | A snapshot whose content is from another seq than its name says is skipped (D49) | `test/storage/durability.test.ts` > "a snapshot whose content is from another seq than its name says is skipped" |
| D20 | The durable exchange works the same on the real file system | `test/storage/nodeFs.test.ts` > "runs, recovers from a snapshot, and sets a snapshot beyond a torn log aside" |
| D21 | A record with the right checksum that this version does not know is not damage: recovery refuses the log and changes no file (property) (D59) | `test/storage/durability.test.ts` > "recovery refuses only a whole record that it does not know, and then it changes nothing (D59)" |
| D22 | One flipped bit in a log, whichever it is, is refused, and no file is changed (D63) | `test/storage/damage.test.ts` > "one flipped bit, whichever it is, never costs an event without the operator's word" |
| D23 | A write that a crash has cut short can end at any character, or miss whole sectors; it is not taken for damage (D63) | `test/storage/logEnd.test.ts` > "can read as zeros where a whole sector is missing: all of it, its end or its beginning" |
| D24 | More than one line, more than one record can have, zeros in a part of a sector, and a damaged newline are damage (D63) | `test/storage/logEnd.test.ts` > "more than one line, more than one record can have, or zeros over many records" |
| D25 | A log that has lost its end, or is gone, is refused if a snapshot shows it (D63) | `test/storage/damage.test.ts` > "a log that has lost its end, exactly between two records" |
| D26 | Missing and double records are refused (D63) | `test/storage/damage.test.ts` > "a missing record, and records that are there twice, as from two writers" |
| D27 | The refusal says what is wrong, what is still good and what can be done (D63) | `test/storage/damage.test.ts` > "says what is wrong, what is still good and what can be done" |
| D28 | What recovery cuts off the log is in a file of its own first, byte for byte, at every moment of a recovery that is cut short (D63) | `test/storage/damage.test.ts` > "no byte is ever gone, and the next recovery comes to the same end" |
| D29 | The same on the real file system, also for bytes that are no text (D63) | `test/storage/nodeFs.test.ts` > "a damaged log is kept byte for byte, and the old one can be put together again" |
| D30 | Nothing that was set aside is ever replaced (D63) | `test/storage/damage.test.ts` > "a second accident at the same place does not replace what was kept in the first one" |
| D31 | A log that changes while recovery reads it is not cut (D63) | `test/storage/damage.test.ts` > "a log that changes while recovery reads it is not cut" |
| D32 | A snapshot is only used with the log that it was made from (D63) | `test/storage/damage.test.ts` > "a snapshot of another history is not used, although it is whole and not ahead: the state is the one of the log" |
| D33 | The log writer stops before it writes if somebody else has changed or deleted the log (D64) | `test/storage/nodeFs.test.ts` > "a server whose log is deleted or changed stops at the next command, and does not write to it (B19)" |
| D34 | Of two writers of one log the first one goes on and the other one stops (D64) | `test/storage/damage.test.ts` > "the first one to write wins; the other one stops before it writes anything" |
| D35 | The names of new directories are durable, too (D49) | `test/storage/nodeFsCalls.test.ts` > "mkdir makes the name of every new directory durable, from the top one down, and does nothing for one that is there" |
| D36 | The lock file keeps every other process out, under whatever name, and is free when its holder is killed (D64) | `test/storage/lockFile.test.ts` > "the lock of another process counts, under whatever name the file is reached, and ends when that process is killed" |
| D37 | The lock stays for as long as the process runs, and a lock that can't be taken is an error (D64) | `test/storage/lockFile.test.ts` > "anything but a busy lock is an error: another content, a folder, a missing folder" |
| D38 | A snapshot of an older version is only used if the log gives the same state (D63) | `test/storage/damage.test.ts` > "one of an older version does not name its log: it is used only if the log gives the same state, also in what the state hash does not cover" |
| D39 | Reading a log piece by piece gives the same events, the same end and the same reason as reading it at once, wherever the pieces end (property) (D66) | `test/storage/logFile.test.ts` > "finds the same events, the same end and the same reason as scanLog, in good logs and in damaged ones" |
| D40 | Recovery goes through the log once and never asks for more than one piece of it at a time (D66) | `test/storage/streaming.test.ts` > "is enough with a good snapshot or without one, and never asks for more than one piece" |
| D41 | A line of the log is as long as it wants to be, up to the longest string; a longer one, or zeros, is passed over without having it in memory (D66) | `test/storage/logFile.test.ts` > "does not hold a long line of zeros in memory, and finds what comes after it" |
| D42 | If the engine can't handle a good record, recovery names it and changes no file, also if a loss is accepted (D66) | `test/storage/streaming.test.ts` > "is an error of the program that names the event, and no file is changed, also if a loss is accepted" |
| D43 | With `snapshotGrowth` all snapshots together stay in proportion to the newest one (D69) | `test/storage/growth.test.ts` > "all snapshots together stay in proportion to the last one" |
| D44 | A mark that is ahead of the log shows that events are gone, like a snapshot (D63, D69) | `test/storage/growth.test.ts` > "shows that the end of the log is gone, as a snapshot does, and nothing is changed" |
| D45 | The format for large states holds everything that the usual one holds, and is only used if every byte is as it was written (D69) | `test/storage/growth.test.ts` > "holds everything that the usual one holds, for every phase, limit and kind of order" |
| D46 | A program that only looks at a log reads the same events and names the same bad lines as before, one event at a time (property) (D66) | `test/storage/logFile.test.ts` > "says the same as readLog about good and bad logs, with the same line numbers, but gives one event at a time" |
| D47 | Wherever a disk is full, nothing that was confirmed is lost, no half snapshot gets a real name, and with some room the market goes on (D69) | `test/storage/fullDisk.test.ts` > "stops the exchange, loses nothing that was confirmed, and with some room the market goes on" |
| D48 | A market whose snapshots have answers that this version would not give is refused, and nothing is changed (D70) | `test/storage/otherRules.test.ts` > "is refused as long as there is a snapshot that has them; nothing is changed, and a loss that is accepted does not help" |
| D49 | Orders that an older version refused and this one accepts are named (D70) | `test/storage/otherRules.test.ts` > "without its snapshots it opens with the right rule, and says which orders have another answer now" |
| D50 | A snapshot of a market whose position limit came late says by which rules it was made; every other one is written as before (D73) | `test/storage/otherRules.test.ts` > "says by which rules it was made; every other one is written as before (D73)" |
| D51 | Such a market is compared with its log only once after an update, and again if an older version has run it in between (D73) | `test/storage/otherRules.test.ts` > "is compared with the log only once if an older version has written it" |
| D52 | A market in which an older version has rounded a position is refused if a snapshot has the old state, and named without one (D74) | `test/storage/otherRules.test.ts` > "without the snapshot it opens with exact positions, and says which orders are refused now" |
| D53 | Records that a snapshot stands for are not parsed again, and recovery still ends exactly as if they were, whatever is wrong with the log (D78) | `test/storage/shortWay.test.ts` > "ends like the long way for a log with a flipped bit, a missing or doubled record, or a changed one with a right checksum (fixed seeds)" |
| D54 | What is read from bytes is what `parseEventLine` reads, or it is left to it (D78) | `test/log/quickRecord.test.ts` > "reads a record as `parseEventLine` does, or leaves it: every flipped bit, and random changes with a new checksum (fixed seeds)" |

## Simulation rules (D48)

| ID | Rule | Checked by |
|---|---|---|
| S1 | Under every seeded mix of commands and faults: outputs and state equal the oracle's, recovery gives the longest prefix the disk holds, and no more is lost than the policy allows (property) | `test/sim/sim.prop.test.ts` > "the durable exchange keeps its promises under every seeded mix of commands and faults" |
| S2 | The same seed gives the same run, line by line (property) | `test/sim/sim.prop.test.ts` > "the same seed gives the same run, line by line" |
| S3 | A longer plan of a seed starts with the shorter one | `test/sim/plan.test.ts` > "a seed always gives the same plan, and a longer plan starts with the shorter one" |
| S4 | Any part of a plan is a valid plan (property) | `test/sim/sim.prop.test.ts` > "any part of a plan is a valid plan, so dropping steps never causes a failure by itself" |
| S5 | Shrinking keeps exactly the steps a failure needs (property) | `test/sim/sim.prop.test.ts` > "shrink keeps exactly the steps a failure needs, in order, and leaves a passing plan alone" |
| S6 | Every fault and every output type really occurs in the runs | `test/sim/simulator.test.ts` > "every fault, every output type and recoveries from a snapshot occur within a few seeds" |
| S7 | The simulator reports one lost event more than the policy allows | `test/sim/simulator.test.ts` > "one event more lost than the policy allows" |
| S8 | A flipped bit excuses only the damaged record and those after it | `test/sim/simulator.test.ts` > "lost events next to a flipped bit: only the damaged record and those after it are excused" |
| S9 | Without one step of recovery the simulator finds bug B4, B5 or B6 again | `test/sim/brokenDisk.test.ts` > "B4: an old snapshot comes back and gives the state of other events" |
| S10 | On such a disk only that one step has no effect | `test/sim/brokenDisk.test.ts` > "only that one step has no effect: everything else works as before" |
| S11 | A run uses the disk that it is given | `test/sim/brokenDisk.test.ts` > "is the one that the exchange uses, so a caller can look at it after every step" |
| S12 | The simulator finds a damaged log that is opened without a word (D63) | `test/sim/simulator.test.ts` > "a damaged log that is opened without a word (BUG_DIARY B14), wherever the damage is" |
| S13 | It finds a refusal without a reason, and one that changes a file (D63) | `test/sim/simulator.test.ts` > "a log that is refused although nothing has damaged it" |
| S14 | It finds an end that was cut off and not kept (D63) | `test/sim/simulator.test.ts` > "an end that is cut off and not kept, or kept under a name that a power cut takes away" |
| S15 | All of this also holds with marks between the snapshots and with snapshots in lines (property) (D69) | `test/sim/sim.prop.test.ts` > "the same with marks between the snapshots and with snapshots in lines (D69)" |

## Real market data rules (LOBSTER, D52, D53, D56)

| ID | Rule | Checked by |
|---|---|---|
| LB1 | A row is read or refused with a reason; no text makes the reader or the rebuild throw (property) | `test/adapters/lobster.prop.test.ts` > "no text makes the reader or the rebuild throw" |
| LB2 | A file with every level from the first order on gives back the exact book: ids, FIFO order, quantities (property) | `test/adapters/lobster.prop.test.ts` > "a file with every level from the first order on rebuilds the exact book: ids, FIFO order, quantities" |
| LB3 | A file that shows only the best levels and starts in the middle of a run matches on every row (property) | `test/adapters/lobster.prop.test.ts` > "a file with little depth that starts in the middle of a run matches on every row" |
| LB4 | One wrong size is reported at exactly its row (property) | `test/adapters/lobster.prop.test.ts` > "one wrong size in the message file is reported at exactly that row" |
| LB5 | A message that can't be applied is counted with its reason and changes nothing | `test/adapters/lobster.test.ts` > "counts every message that can't be applied, with its reason, and changes nothing" |
| LB6 | A level is taken from the orderbook file only when it comes into view from below | `test/adapters/lobster.test.ts` > "a level that comes into view is taken over; a level that appears inside the view is a mismatch" |
| LB7 | The comparison with our engine goes on from the recorded book after a difference | `test/adapters/lobster.test.ts` > "after a difference the next executions are compared again, on both sides of the book" |
| LB8 | A time is read as the nearest nanosecond, also if it has more than 9 decimals (property) | `test/adapters/lobster.prop.test.ts` > "a time that a program kept as a float still gives the exact nanosecond" |
| LB9 | An execution where our engine picks quantity whose place in the queue the file does not show is counted apart | `test/adapters/lobster.test.ts` > "counts apart when our engine picks quantity whose place in the queue the file does not show" |
| LB10 | Rebuilding row by row gives the same report as in one go, and stops for good at the end or at a difference | `test/adapters/lobster.test.ts` > "goes row by row, and stops for good at the end or at a difference" |

## OCaml engine rules (D54)

What both engines print is compared by `npm run ocaml:diff`, which needs OCaml. The tests here check the
comparison itself.

| ID | Rule | Checked by |
|---|---|---|
| O1 | Every story about the book, the risk gate and the auction is also an OCaml expect test, with the same commands and the same text | `test/ocaml.test.ts` > "the OCaml engine tells the same stories" |
| O2 | The text that is compared has every output, the hashes, the state and the valid length of the log | `test/replay/canonical.test.ts` > "one line per event, the hash after every n-th, the state, and how much of the log was valid" |
| O3 | The random logs have every command type, small and very large numbers, and no total that TypeScript would round | `test/sim/crossCheck.test.ts` > "have every command type, small and very large numbers, and no total above 2^53 - 1" |
| O4 | They have records of all log versions, unusual spelling and damage | `test/sim/crossCheck.test.ts` > "have records of all three versions, unusual spelling, and damage in about half of them" |
| O5 | An engine that forgets one rule is found, and the commands are shrunk to the ones that show it | `test/sim/crossCheck.test.ts` > "finds an engine that forgets one rule, and shrinks the commands to the ones it needs" |
| O6 | A log that is not damaged is valid to the end and gives back its commands, in every version and spelling | `test/sim/crossCheck.test.ts` > "a log that is not damaged is valid to the end and gives back its commands, in every version and spelling" |

## Checks that do not depend on the engine (D71)

| ID | Rule | Checked by |
|---|---|---|
| X1 | A second market, written from the rules and with exact integers, gives the same answers and states | `test/model/plainMarket.test.ts` > "the same for markets that differ more: limits that are lowered, many traders, deep and wide books, whole days" |
| X2 | It shares no code with the program | `test/model/plainMarket.test.ts` > "shares nothing with the program: it imports nothing, and nothing in src/ knows it" |
| X3 | The same for small auctions, where every rule for a tie is needed (D43) | `test/model/plainMarket.test.ts` > "the same for thousands of small closing auctions, where many prices trade the same volume" |
| X11 | The same with quantities close to 2^53 - 1, position by position (D74) | `test/model/plainMarket.test.ts` > "the same with quantities close to 2^53 - 1, where traders without a limit reach the largest position there is (D74)" |
| X4 | No lot is lost, nobody with priority is passed over, nobody gets beyond a limit, and every refusal is right | `test/model/outside.test.ts` > "no lot is lost, nobody is passed over or gets beyond a limit, and every refusal is right: %s" |
| X5 | Names of traders and numbers of orders decide nothing | `test/model/related.test.ts` > "names of traders and numbers of orders change nothing but themselves, even if later orders have smaller numbers" |
| X6 | Continuous trading treats buyers and sellers alike | `test/model/related.test.ts` > "buyers and sellers exchanged, and the prices turned over: continuous trading knows no side that is better" |
| X7 | Only differences of prices and proportions of quantities matter there | `test/model/related.test.ts` > "every quantity and every limit times 1000" |
| X8 | A refused command changes nothing for the ones after it | `test/model/related.test.ts` > "commands that are refused in between change nothing for the others, and every order can be sent twice" |
| X9 | The time and the reference of a command decide nothing | `test/model/related.test.ts` > "the time and the reference of a command change nothing" |
| X10 | A market that is written down and read again after every event goes on in the same way (D40) | `test/model/related.test.ts` > "a market that is written down and read again after every event goes on in the same way" |

## Model rules (TLA+, D51)

Checked by TLC in every reachable state of its model, within the bounds (`npm run tla`).

| ID | Rule | Checked by |
|---|---|---|
| T1 | While the exchange is ready, its state is exactly the events of the log | `spec/Recovery.tla` > "StateIsTheLog" |
| T2 | The events that the durability policy promised survive a power cut, all of them survive the death of the process, and a damaged record costs only itself until a loss is accepted | `spec/Recovery.tla` > "PromiseKept" |
| T3 | After a power cut no snapshot is ahead of the log | `spec/Recovery.tla` > "NoSnapshotAhead" |
| T4 | A torn or damaged record is never applied | `spec/Recovery.tla` > "NoGarbageApplied" |
| T5 | A file under a real snapshot name is complete | `spec/Recovery.tla` > "SnapshotsAreWhole" |
| T8 | A crash alone never makes a start refuse the log (D63) | `spec/Recovery.tla` > "RefusesOnlyDamage" |
| T9 | What is cut off the log is in another file that survives a power cut (D63) | `spec/Recovery.tla` > "CutIsKept" |
| T6 | Every action of the model maps to code that exists | `test/tla.test.ts` > "docs/tla.md maps every action to functions that exist" |
| T7 | Each step in `spec/variants.json` breaks an invariant when it is left out, and a test of the real code covers the same step | `test/tla.test.ts` > "every step that can be left out breaks an invariant of the model and has a test of the real code" |
| T10 | In continuous trading the book is never crossed | `spec/Matching.tla` > "NotCrossed" |
| T11 | Nobody with a better price or an earlier place is passed over (D6) | `spec/Matching.tla` > "NobodyIsPassedOver" |
| T12 | Every trade is at the price of the order that was there first (D7) | `spec/Matching.tla` > "TradesAreAtTheMakersPrice" |
| T13 | An amend keeps the place in the queue if and only if it asks for no more lots at the same price (D29) | `spec/Matching.tla` > "PlacesAreKeptOrLost" |
| T14 | Nobody trades with themselves, and all positions together are 0 (D30) | `spec/Matching.tla` > "NobodyTradesWithHimself" |
| T15 | No accepted command brings anybody beyond the position limit, also when the limit is lowered and raised (D32, D70) | `spec/Matching.tla` > "LimitHolds" |
| T16 | Whoever is beyond the limit can come back lot by lot (D70) | `spec/Matching.tla` > "WayBackIsOpen" |
| T17 | Within small bounds the engine has exactly the states and steps of the model (D72) | `test/engine/smallWorld.test.ts` > "the engine has exactly the states and steps of the TLA+ model" |
| T18 | Whatever crosses on the way, nobody trades more than the largest quantity they ever asked for (D87) | `spec/Amend.tla` > "NeverMoreThanAskedFor" |
| T19 | Once an amend has arrived, the order gets no further than it says, or stays where it is if it is further already (D87) | `spec/Amend.tla` > "AnAmendIsKept" |
| T20 | An open order is as large as what it has filled and what is left of it (D87) | `spec/Amend.tla` > "WholeIsFilledAndLeft" |
| T21 | No order gets beyond the largest quantity in steps (D32, D87) | `spec/Amend.tla` > "NoLargerThanAllowed" |
| T22 | A finished order stays finished (D87) | `spec/Amend.tla` > "FinishedStaysFinished" |
| T23 | Within small bounds the engine does with an order exactly what this model says (D87) | `test/engine/amendWorld.test.ts` > "the engine has exactly the states and steps of the TLA+ model, and every answer to a request comes" |
| T24 | An amend by the whole quantity is one by the rest of it, or a cancel, so what the model of matching says holds for it, too (D72, D87) | `test/engine/smallWorld.test.ts` > "an amend to a whole quantity does what one to the rest of it does, or a cancel if nothing is left of it" |

## Trading phase and closing auction rules

| ID | Rule | Checked by |
|---|---|---|
| A1 | Each phase accepts only its commands; others are Rejected "wrong phase"; illegal phase changes are rejected (D42) | `test/auction/auction.test.ts` > "A1. phases accept only their commands; an illegal phase change is rejected" |
| A2 | The allowed phase transitions (D42) | `test/auction/rules.test.ts` > "the whole transition table" |
| A3 | In the auction, limit orders rest without matching; IOC, FOK and post-only are refused (D42) | `test/auction/auction.test.ts` > "A2. auction input: limit orders inside the band rest WITHOUT matching (the book may cross); IOC, FOK and post-only are refused" |
| A4 | Stage-1 band = reference +/- X %, inclusive, rounded inwards (D42) | `test/auction/rules.test.ts` > "B2. the band is inclusive at both ends; amends outside the band are refused" |
| A5 | NoCancel: no cancel/amend; new limits within [lowest ask, highest bid] from the end of Input (D42) | `test/auction/auction.test.ts` > "A3. cancel and amend are allowed in Input; in NoCancel new limits must lie between the lowest ask and the highest bid" |
| A6 | NoCancel keeps the stage-1 band if a side was empty (D42) | `test/auction/rules.test.ts` > "B3. if one side is empty at the end of Input, NoCancel keeps the stage-1 band" |
| A7 | The random close falls at a seeded event; the uncross happens before that event (D42) | `test/auction/rules.test.ts` > "B1. a second RandomClose while in RandomClose is rejected; with seed 7 the close falls two events later" |
| A8 | Uncross: maximum executable volume (D43) | `test/auction/uncross.test.ts` > "U1. maximum executable volume wins" |
| A9 | Uncross tie -> minimum surplus (D43) | `test/auction/uncross.test.ts` > "U2. tie on volume -> minimum surplus" |
| A10 | Uncross tie -> market pressure: all buy surplus -> highest, all sell surplus -> lowest (D43) | `test/auction/uncross.test.ts` > "U3. tie on volume and surplus, all buy surplus -> the highest price (market pressure)" |
| A11 | Uncross tie -> the price closest to the reference (D43) | `test/auction/uncross.test.ts` > "U5. no surplus at the tied prices -> the price closest to the reference" |
| A12 | At-auction orders fill before limit orders at the same price (D43) | `test/auction/uncross.test.ts` > "U7. at-auction orders fill before limit orders at the same price" |
| A13 | Unfilled at-auction orders are cancelled at the uncross (D43) | `test/auction/auction.test.ts` > "A6. an auction with nothing to match uncrosses with no trades; the waiting at-auction order is cancelled" |
| A14 | The real uncross equals the brute-force reference (differential) (D43) | `test/auction/uncross.test.ts` > "the real uncross equals the brute-force reference (differential)" |
| A15 | No buy fills above / sell fills below the clearing price; all fills at that price | `test/auction/uncross.test.ts` > "every fill is at the clearing price; no buy fills above its limit, no sell below; volume = sum of fills" |
| A16 | The matched volume is the maximum over all prices | `test/auction/uncross.test.ts` > "the matched volume is the maximum over ALL prices (every integer from 1 to 200)" |
| A17 | At most one partially filled order per side; priority is respected | `test/auction/uncross.test.ts` > "at most one partially filled order per side, and higher-priority orders fill completely first" |
| A18 | After the close the book is not crossed; replay is exact; positions sum to zero (property) | `test/auction/auction.test.ts` > "replay of the log gives the same outputs and hash; after the close the book is not crossed; positions sum to zero" |
| A19 | The feed publishes the indicative price and imbalance during the call (D43) | `test/auction/auction.test.ts` > "A7. the feed publishes the indicative price and imbalance during the call" |
| A20 | Risk limits apply in the auction, counting waiting at-auction orders (D32, D43) | `test/auction/rules.test.ts` > "B4. risk limits apply in the auction too, counting waiting at-auction orders" |
| A21 | Auction book methods: real book = reference book (differential) | `test/auction/auction.test.ts` > "auctionRest, auctionAmend, auctionFill and cancel leave both books identical" |
| A22 | Snapshots restore the auction state, at-auction orders included (D40, D44) | `test/auction/auction.test.ts` > "a snapshot taken at any point of an auction restores the same state, at-auction orders included" |
| A23 | The band is exact for every reference price and never ends above the largest price (property) (D42) | `test/auction/rules.test.ts` > "the band is exact for every reference price and ends at the largest price that exists" |
| A24 | Orders are paired exactly also when the total is above 2^53 - 1 lots (D43) | `test/auction/uncross.test.ts` > "U10. lots are paired exactly also when their total is above 2^53 - 1, where numbers are rounded" |
| A25 | An at-auction order needs an id that was never used (D8, D43) | `test/auction/rules.test.ts` > "B8. an at-auction order with an id that was used before is refused, also if that order is gone" |
| A26 | Uncross tie with buyers over at one price and sellers over at another -> the price closest to the reference (D43) | `test/auction/uncross.test.ts` > "U11. tie on volume and surplus, buyers over at one price and sellers over at the other -> closest to the reference" |
| A27 | The price is right also when demand or supply is above 2^53 - 1 lots, where numbers are rounded (D43, D54) | `test/auction/uncross.test.ts` > "U12. the price is the one with the most lots also when the totals are above 2^53 - 1, where numbers are rounded" |
| A28 | In the auction an amend by the whole quantity follows the same rules, and nothing trades before the end (D43, D87) | `test/stories/amendWhole.stories.test.ts` > "E4. in the auction the same rules hold, and nothing trades before its end" |
| A29 | In the uncross two orders of the same trader may trade with each other, whatever their mode says; in continuous trading never (D30, D43) | `test/auction/auction.test.ts` > "A8. in continuous trading an order never trades with one of the same trader; in the uncross it does, whatever its mode says, and only what he trades with others changes his position" |
| A30 | The price and the fills of an auction do not depend on whose orders they are (D43) | `test/auction/auction.test.ts` > "whose orders they are makes no difference in the uncross: the same price, the same fills, and nobody's order is cancelled because of it" |

## Halts, mass cancels and disabled traders (D88, D89, D92)

| ID | Rule | Checked by |
|---|---|---|
| H1 | In a halted market every new order and every amend is Rejected "market halted", cancels go on, and after it the book is as it was | `test/stories/halt.stories.test.ts` > "H1. no order is taken and none is changed, but everybody can cancel; then the market goes on with the book as it was" |
| H2 | A second halt and a second resume change nothing, and they say since when | `test/stories/halt.stories.test.ts` > "H2. a second halt and a second resume change nothing, and they say so" |
| H3 | A halt lies on top of the phase: phase and limits can be changed, and the market stays halted | `test/stories/halt.stories.test.ts` > "H3. it lies on top of the phase: the operator can change the phase and the limits, and the market stays halted" |
| H4 | In a halted market no auction ends with a trade | `test/stories/halt.stories.test.ts` > "H4. an auction does not end with trades in a halted market; after the halt it does" |
| H5 | A halt gives nobody a right that the phase does not give | `test/stories/halt.stories.test.ts` > "H5. a halt gives nobody a right that he does not have: in the last part of an auction there are still no cancels" |
| H6 | A random close that is due waits for the first event after the halt | `test/stories/halt.stories.test.ts` > "H6. a random close that is due waits for the end of the halt, and the first event after it comes too late for the auction" |
| H7 | A halt whose own event is the one of the random close comes before the close | `test/stories/halt.stories.test.ts` > "H7. a halt that comes at the moment of the random close comes before it" |
| H8 | An auction can be given up without a trade: halt, cancel all orders, close | `test/stories/halt.stories.test.ts` > "H8. to give up an auction without a trade: halt, cancel all orders, close" |
| H9 | In every state of a small market: nothing trades and nothing is taken or changed in a halt, and what is refused changes nothing | `test/engine/haltWorld.test.ts` > "in a halted market nothing trades and nothing is taken or changed, whatever comes; and what is refused changes nothing" |
| H10 | In every state of a small market: a halt and its end leave everything as it was | `test/engine/haltWorld.test.ts` > "a halt and its end leave everything as it was, and each of them can come twice" |
| H11 | In every state of a small market: whatever is accepted in a halt has the same answer without it | `test/engine/haltWorld.test.ts` > "a halt takes away and gives nothing: whatever is accepted in it has the same answer without it" |
| H12 | CancelAll cancels all orders of its sender on both sides, in the order of the book, and nobody else's | `test/stories/halt.stories.test.ts` > "C1. all of one participant: on both sides, best price first and then by age, and nobody else's" |
| H13 | Of an order that is partly filled the rest is cancelled; trades, positions, the last price and the used id stay | `test/stories/halt.stories.test.ts` > "C2. of an order that is partly filled the rest is cancelled; its trades, the positions and the last price stay" |
| H14 | A mass cancel always says how many orders it were, also if it is none | `test/stories/halt.stories.test.ts` > "C3. who has no open orders hears that it were none, and so does everybody the second time" |
| H15 | In the input part of an auction it is also about the at-auction orders that wait | `test/stories/halt.stories.test.ts` > "C4. in the input part of an auction it is also about the orders without a price that wait for the uncross" |
| H16 | After the input part a participant's CancelAll is refused as a whole; the operator's works in every phase | `test/stories/halt.stories.test.ts` > "C5. after it a participant can cancel nothing any more, not even all at once; the operator can" |
| H17 | In every state of a small market a mass cancel is the same as one cancel after the other, in one event | `test/engine/haltWorld.test.ts` > "a mass cancel is the same as one cancel after the other, and says the same; where a participant can't cancel one order, he can't cancel all" |
| H18 | Halted markets give the same answers and states in the engine and in the market that shares nothing with it (D71) | `test/model/plainMarket.test.ts` > "the same for markets that are halted, and in which somebody cancels all orders, in every phase (D88)" |
| H19 | Each command has a record type of its own, and whose orders are cancelled is always in it | `test/log/logVersions.test.ts` > "each has a type of its own, and whose orders are cancelled is always in the record" |
| H20 | A record that leaves open whose orders are cancelled is refused | `test/log/logVersions.test.ts` > "refuses everything that leaves open whose orders they are, and all of them in v1" |
| H21 | A halt is in the state hash and in all three forms of a saved state | `test/engine/haltWorld.test.ts` > "whatever is halted stays halted when it is written down and read again, in all three formats" |
| H22 | A market from before there were halts keeps every answer and every hash | `test/storage/marketBeforeHalts.test.ts` > "gives the answers and the state hashes that the older version gave, after every event" |
| H23 | Only the operator can halt, resume, or cancel the orders of somebody else; a refused request is in no log | `test/server/halt.test.ts` > "only the operator can halt, resume, or cancel the orders of somebody else, and nothing of a refused request is in the log" |
| H24 | The operator has to say whose orders, and a name that nobody has is refused | `test/server/halt.test.ts` > "the operator has to say whose orders they are, and a name that is not quite right cancels nothing" |
| H25 | The same request with the same ref counts once and has the same answer (D59) | `test/server/halt.test.ts` > "is in the log once and has the same answer, whatever has happened since; without a ref, or with another one, it is a new one" |
| H26 | The refs of the operator are not those of the trader whose orders are cancelled | `test/server/halt.test.ts` > "the refs of the operator are not the ones of the trader whose orders he cancels, also after a restart" |
| H27 | After a crash or a stop the market is still halted, and cancelled orders are gone | `test/server/halt.test.ts` > "the market is still halted, the cancelled orders are gone, and the trades and positions are there: after a crash and after a stop" |
| H28 | A crash after any byte of a mass cancel leaves all of its orders or none, and asking again settles it | `test/server/halt.test.ts` > "a crash while a mass cancel is written, after any number of bytes: all of the orders are gone or none, and asking again settles it" |
| H29 | Whoever only has the log comes to the same state and the same answers | `test/server/halt.test.ts` > "whoever only has the log comes to the same state, halted or not, and the same answers" |
| H30 | Of orders that arrive while the market is halted, the ones before the halt count and the ones after it are refused | `test/server/halt.test.ts` > "orders that arrive while the market is halted: every one before it counts, every one after it is refused, and each sender hears the truth" |
| H31 | The reply names every order that was cancelled, only to whoever has asked | `test/server/halt.test.ts` > "the answer names every order that was cancelled, only to the one who has asked, and again if he asks again" |
| H32 | The status says if the market is halted, and since which event | `test/server/halt.test.ts` > "the status says to everybody if the market is halted, and since which event" |
| H33 | A trader whose own program sends without a pause can still cancel all of their orders | `test/server/halt.test.ts` > "a trader whose own program sends without a pause can still cancel all of his orders; this has a limit of its own" |
| H34 | What the operator does has no limit | `test/server/halt.test.ts` > "the operator has no limit, and his commands are not counted as the ones of a trader" |
| H35 | A command that is refused does not use up the limit of all traders | `test/server/halt.test.ts` > "one program that sends without a pause does not use up the limit of all traders, and the operator gets through in any case (B47)" |
| H36 | Whose token it is counts when all of the request is there | `test/server/halt.test.ts` > "a request whose body comes slowly does not outlive the token that it was sent with (B48)" |
| H37 | To shut one trader out, their tokens are revoked and then their orders cancelled | `test/server/halt.test.ts` > "to put one trader out: take his tokens back, and then cancel his orders. He comes back when the operator gives him a new one" |
| H38 | The house does not trade in a halted market | `test/server/halt.test.ts` > "the house does not trade in it either, and starts again after it" |
| H39 | On three machines a halt counts when it is confirmed, at the same place among the orders on each of them (D83) | `test/cluster/halt.test.ts` > "a halt counts when it is confirmed: orders that were on their way before it get in, later ones do not, on every machine" |
| H40 | The next leader goes on with a halted market | `test/cluster/halt.test.ts` > "the next leader goes on with a halted market, answers the same request in the same way, and ends the halt when the operator says so" |
| H41 | A mass cancel that nobody has confirmed is not done anywhere, and asking again does it once | `test/cluster/halt.test.ts` > "if the leader is lost before anybody has confirmed a mass cancel, the sender hears just that, nothing is cancelled anywhere, and asking again does it once" |
| H42 | A mass cancel that another machine has written down is done by the next leader, once | `test/cluster/halt.test.ts` > "if the leader is lost after another machine has it, but before anybody has heard of it, the next leader has it, and asking again gives its place" |
| H43 | A power cut of any machine loses neither a halt nor a mass cancel | `test/cluster/halt.test.ts` > "a power cut of any machine loses neither the halt nor the cancels, and the answer is known again" |
| H44 | The page sends whose orders the operator cancels, and leaves out what the server knows itself | `test/web/stop.test.ts` > "a new order without its number and its trader, and everything else as it is: whose orders the operator cancels is never left out" |
| H45 | The operator gets through even when the operator's own address has used up its requests; a wrong key does not help | `test/server/halt.test.ts` > "a program at the operator's own address that asks without a pause does not keep him out either, and a wrong key does not help it (B49)" |
| H46 | A command of the operator does not reserve anybody's name for good (D75) | `test/cluster/halt.test.ts` > "what the operator does makes nobody's name his for good, not even his own: only a trader's own command does (D75)" |
| H47 | For a log or a market that no server runs, `replay` and `recover` say that it is halted | `test/cli/programs.test.ts` > "`replay` and `recover` say that a market is halted, and since when (D88)" |
| H48 | Both market-data feeds still give the book of the engine after a mass cancel | `test/marketdata/feed.prop.test.ts` > "the same for both feeds in markets with auctions, halts and mass cancels, where one event can empty many levels (D88)" |
| H49 | A restart at any time changes no answer and no state of a market that is halted now and then | `test/storage/restarts.test.ts` > "the same in a market that is halted in every phase, and where orders are cancelled all at once (D88)" |
| H50 | A command that is in the log already does not use up the limit of all traders | `test/server/halt.test.ts` > "a program that sends the same request again and again does not use it up either: it is in the log once, so it counts once (B47)" |
| H51 | All traders together can cancel all of their orders only so often, apart from the orders and from the operator | `test/server/halt.test.ts` > "many traders who cancel all of their orders at once can't flood the log either, and they are not in the way of the orders or of the operator" |
| H52 | A mass cancel for one participant looks only at that participant's orders, however large the book is (D89) | `test/engine/inPlace.test.ts` > "a mass cancel for one participant, and the check of his position limit, look at nobody else's orders, however many there are (D89)" |
| H53 | The prices that a mass cancel leaves empty go together (D89) | `test/engine/inPlace.test.ts` > "a mass cancel goes through the prices of each side once, and not once for every price that it leaves empty (D89)" |
| H54 | Together they leave the same prices as one after the other, in both structures (D45) | `test/book/ladder.prop.test.ts` > "levels that go together leave what is left when they go one by one, in both structures (property, D89)" |
| H55 | A price that should go and is not there is an error | `test/book/ladder.prop.test.ts` > "levels that go together: a price that is not there, or that comes out of order, is an error and not a book with a hole" |
| H56 | Of a mass cancel or a halt that the disk does not take nobody hears that it counts; after the next start it does or it does not, and asking again settles it | `test/server/halt.test.ts` > "a disk that takes only a part of the record, or can't say that it is safe: nobody hears that it counts, and after the next start it does or it does not, and asking again settles it" |
| H57 | Whatever the order in which orders, trades, mass cancels and the commands of several operators arrive: every lot is traded, cancelled or open, and a mass cancel leaves nothing that came before it | `test/server/halt.test.ts` > "orders, trades, mass cancels and two operators overtake each other: every lot is traded, cancelled or open, and nothing that came before a mass cancel is left after it" |
| H58 | On three machines a mass cancel is about what is open at its place in the log, also about what its sender could not know | `test/cluster/halt.test.ts` > "a mass cancel is about what is open at its place in the log, and not about what its sender saw: also about a trade and an order that were on their way before it" |
| H59 | Commands of two operators at two machines at the same moment have one order, the same everywhere | `test/cluster/halt.test.ts` > "two operators at two machines at the same moment: each command has one place, the same everywhere, and every order is cancelled once" |
| H60 | A machine that is behind says where the command is and how far it is itself, and not what the command has done | `test/server/halt.test.ts` > "a machine that is behind the others says at which place the command is, but not what it has done; and its status says how far it has got itself" |
| H61 | Whatever an operator has done to the market is in the log, with its time and its ref, and nothing that was refused | `test/server/halt.test.ts` > "the log says what the operators have done, when, and with which ref, and nothing of what was refused. The guide has the command that shows it" |
| H62 | A halt is about orders: signing in and taking back tokens go on | `test/server/halt.test.ts` > "is about orders and nothing else: everybody can sign in, and the operator can take back tokens" |
| H63 | A disabled trader has no open order, no new one of theirs gets in, and the others trade on (D92) | `test/stories/disable.stories.test.ts` > "X1. his orders are gone and no new one gets in, whatever kind it is; the others trade on, and his position stays" |
| H64 | Whoever is enabled begins with nothing in the book (D92) | `test/stories/disable.stories.test.ts` > "X2. when he is enabled he begins with nothing in the book, and a number that was refused is still free" |
| H65 | A second Disable and an Enable of somebody who is not disabled change nothing, and they say so (D92) | `test/stories/disable.stories.test.ts` > "X3. said twice, it says since when; and nobody is enabled who was not disabled" |
| H66 | It works in every phase, also for at-auction orders that wait; a random close that is due comes first (D92) | `test/stories/disable.stories.test.ts` > "X4. in the part of an auction in which nobody can cancel the operator still can, also what waits for the uncross; a close that is due comes first" |
| H67 | It works in a halted market, and outlasts the halt (D92) | `test/stories/disable.stories.test.ts` > "X5. in a halted market it can be said, too. The halt is the first reason why an order is refused, and after it he is still out" |
| H68 | In every state of a small market: whoever is disabled has no open order, and nothing that they send changes anything (D92) | `test/engine/disableWorld.test.ts` > "whoever is disabled has no open order, and no order of his gets in; whatever he sends changes nothing" |
| H69 | In every state of a small market: for everybody else nothing is different (D92) | `test/engine/disableWorld.test.ts` > "for everybody else nothing is different: the same answers as if the other one had only had his orders cancelled" |
| H70 | In every state of a small market: a Disable is the operator's mass cancel and one thing more, and an Enable takes away only that (D92) | `test/engine/disableWorld.test.ts` > "to disable is to cancel all of his orders as the operator does, and one thing more; to enable takes away only that" |
| H71 | Who is disabled is in the state hash and in all three forms of a saved state (D92) | `test/engine/disableWorld.test.ts` > "whoever is disabled stays it when the state is written down and read again, in all three formats" |
| H72 | A market from before traders could be disabled keeps every answer and every hash (D92) | `test/storage/marketBeforeDisables.test.ts` > "gives the answers and the state hashes that the older version gave, after every event" |
| H73 | Only the operator can disable and enable, the request has to say exactly whom, and a refused request is in no log (D92) | `test/server/disable.test.ts` > "is for the operator only, has to say exactly who, and nothing of a refused request is in the log" |
| H74 | What a disabled trader goes on sending is not written down (D92) | `test/server/disable.test.ts` > "is one event: his orders are gone, he is told since when, and what he goes on sending fills neither the log nor his limit; the others trade on" |
| H75 | The same request with the same ref counts once, and a late copy does not disable the trader again (D59, D92) | `test/server/disable.test.ts` > "counts once if the answer got lost, and a late copy of it does not put him out again" |
| H76 | A disabled trader still hears what has become of an order that they had sent before (D59, D92) | `test/server/disable.test.ts` > "does not hide from him what has become of an order that he had sent before: the same request again has its old answer" |
| H77 | It lasts over a stop, a crash and in the state that a page begins with (D92) | `test/server/disable.test.ts` > "lasts: after a stop with a snapshot, after a crash, and in the state that a new page begins with" |
| H78 | A crash after any byte of a Disable leaves all of it or nothing, and asking again settles it (D92) | `test/server/disable.test.ts` > "a crash while it is written, after any number of bytes: he is out and his orders are gone, or neither" |
| H79 | It is in the log with its time and its ref (D92) | `test/server/disable.test.ts` > "is in the log with its time and its ref. The guide has the command that shows it" |
| H80 | On three machines it counts from its place in the log on, everywhere and also under the next leader (D83, D92) | `test/cluster/halt.test.ts` > "whoever is disabled is out from its place in the log on: an order that was on its way before it is cancelled with the others, a later one is refused, on every machine and also under the next leader (D92)" |
| H81 | For a log or a market that no server runs, `replay` and `recover` say who is disabled (D92) | `test/cli/programs.test.ts` > "and who is disabled (D92)" |

## Log rules

| ID | Rule | Checked by |
|---|---|---|
| G1 | The writer writes v3 records (v2 body with fixed key order + CRC-32) (D22, D38) | `test/log/logVersions.test.ts` > "every record the writer writes is v3 with a checksum, and round-trips (property)" |
| G2 | commands -> log -> reader gives identical commands (D14) | `test/log/eventLog.prop.test.ts` > "commands -> sequencer -> file -> reader -> identical commands" |
| G3 | Appending never rewrites earlier lines (D14) | `test/log/eventLog.prop.test.ts` > "appending never rewrites earlier lines" |
| G4 | Bad lines are rejected with their line number (D14) | `test/log/eventLog.prop.test.ts` > "reports every bad line" |
| G5 | v1 records are read; their orders get the participant "legacy" (D22) | `test/log/logVersions.test.ts` > "a v1 line becomes an order of the legacy participant" |
| G6 | Version and participant problems are rejected with line numbers (D22) | `test/log/logVersions.test.ts` > "v1 and v2 problems are reported with line numbers" |
| G7 | The sequencer assigns 1, 2, 3, ... and timestamps from the injected clock | `test/log/eventLog.prop.test.ts` > "assigns 1, 2, 3, ... and timestamps from the injected clock" |
| G8 | The reader never throws on a bad line (non-objects, wrong types, inherited names like "toString") (B1) | `test/log/eventLog.prop.test.ts` > "reports bad shapes, bad types and several fields at once (mutation-testing gaps)" |
| G9 | postOnly is written only when true; NewFOK exists only in v2 (D27, D28) | `test/log/logVersions.test.ts` > "rejects postOnly other than true, and FOK or postOnly in a v1 record" |
| G10 | Amend has a new price, a quantity, or both; stp is written only when set (D29, D30) | `test/log/logVersions.test.ts` > "rejects an Amend with no change, bad values, Amend in v1, and unknown stp modes" |
| G11 | ConfigSet writes only set keys in a fixed order; bad configs are rejected with line numbers (D33) | `test/log/logVersions.test.ts` > "rejects bad configs with line numbers" |
| G12 | A v3 record can have a ref, the sender's own number: 1-32 letters, digits, _ or -, written only when there is one (D59) | `test/log/logVersions.test.ts` > "is refused if it is not a valid one, and in v1 and v2" |
| G13 | Refs change nothing that a replay gives (property) (D59) | `test/log/logVersions.test.ts` > "does not change anything that a replay gives: every ref on every command, or none (property)" |
| G14 | The quantity of an Amend is newTotalQty, the whole order, or in older logs newQty, what should be left; never both (D87) | `test/log/logVersions.test.ts` > "an Amend that names the whole order has a field of its own, so every record says itself what its number means (D87)" |

## Engine and replay rules

| ID | Rule | Checked by |
|---|---|---|
| R1 | The engine only accepts seq = lastSeq + 1; otherwise SequenceError (D13) | `test/engine/engine.prop.test.ts` > "throws on a gap" |
| R2 | A SequenceError leaves the state unchanged | `test/stories/pipeline.stories.test.ts` > "L2. the engine throws SequenceError on a gap and keeps its state" |
| R3 | step never changes its input; same input, same output (D12) | `test/engine/engine.prop.test.ts` > "step never changes its input state, and the same input gives the same output" |
| R4 | stepInPlace gives exactly the same results as step (D12) | `test/engine/engine.prop.test.ts` > "stepInPlace gives exactly the same results as step" |
| R5 | Live run and replay of its log reach the same hash and checkpoints (D15) | `test/replay/replay.prop.test.ts` > "live run -> log -> replay (3 times) gives the same final hash and every checkpoint" |
| R6 | replay --until k equals the live state after event k | `test/replay/replay.prop.test.ts` > "replay --until k equals the live state right after event k" |
| R7 | The state hash covers lastSeq, book (with participant), used ids, risk state and trading phase (D15, D23, D34, D44) | `test/replay/replay.prop.test.ts` > "canonical form is stable and readable" |
| R8 | The v1 sample log replays to the committed checkpoints (D22, D23) | `test/log/logVersions.test.ts` > "examples/sample.ndjson (v1) still loads and replays to the regenerated checkpoints" |
| R9 | The matching core uses no clock, randomness or I/O | `test/purity.test.ts` > "uses no clock, randomness or I/O" |
| R10 | Replay gives the same outputs as the live run, event by event | `test/replay/replay.prop.test.ts` > "replay outputs equal the live outputs, event by event (property)" |
| R11 | Checkpoints are taken exactly after events whose seq is a multiple of N | `test/replay/replay.prop.test.ts` > "checkpoints are taken exactly at multiples of N" |
| R12 | usedIds in the hash are sorted whatever order ids arrive in | `test/replay/replay.prop.test.ts` > "usedIds in the hash are sorted even when ids arrive out of order" |
| R13 | The hash covers the post-only flag of a resting order (D29) | `test/domain/participants.test.ts` > "a resting post-only order hashes differently from a plain limit order" |
| R14 | An event can have any number of outputs: all of them are there, in order (D65) | `test/engine/largeEvents.test.ts` > "%s: every output is there, in order, and the size of the event does not change what it does" |
| R15 | The engine can handle every event that the log takes, so a market whose log has a very large one opens again (D65) | `test/engine/largeEvents.test.ts` > "%s: a market whose log has such an event opens again, as often as you like, and goes on" |
| R16 | No list that grows with the market is spread into a call (D65) | `test/spread.test.ts` > "in the whole program there are only the ones above" |
| R17 | After a very large event both engines have the same state (D54, D65) | `test/engine/largeEvents.test.ts` > "the state after each of them is the one that the OCaml engine comes to" |
| R18 | The ids that were used are the same as in a plain Map, whatever they are, and a used one stays used (property) (D68) | `test/book/owners.test.ts` > "answers like a Map, and lists the ids in ascending order (property)" |
| R19 | The state hash is computed in pieces and is the hash of the same text as before (D15, D68) | `test/book/owners.test.ts` > "is the SHA-256 of the same text as before, however long it is" |
| R20 | Every number in a command is a whole one from 1 to 2^53 - 1, or the record is refused (D1) | `test/engine/borders.test.ts` > "every number of every command is a whole one from 1 to 2^53 - 1, or the record is refused" |
| R21 | The largest quantity trades exactly, at the smallest and at the largest price | `test/engine/borders.test.ts` > "orders for the largest quantity at the smallest and the largest price trade exactly" |
| R22 | The last event number is 2^53 - 1, and after it the engine takes nothing more and keeps its state | `test/engine/borders.test.ts` > "the last event number is 2^53 - 1: that event is taken, and then there is no other" |
| R23 | A long history of amends and cancels leaves nothing behind but the used ids | `test/engine/borders.test.ts` > "an order that is amended thousands of times is still one order, with its last price and quantity" |
| R24 | A market that is closed and opened again at any time gives the same answers and states, with and without its newest snapshot (D41) | `test/storage/restarts.test.ts` > "change no answer and no state, whenever they come and whatever the newest snapshot is" |
| R25 | `step` changes nothing of the old state, `stepInPlace` changes book and positions in place, and both give the same (D79) | `test/engine/inPlace.test.ts` > "`step` leaves the old state as it was, also its positions, and gives the same new one (random commands)" |
| R26 | What the orders have filled is in the state hash from the first amend by a whole quantity on; before that the hash is the one of format v4 (D44, D87) | `test/replay/replay.prop.test.ts` > "has what the orders have filled from the first amend by a whole quantity on, and not before, so older logs keep their hashes (D87)" |
| R27 | What an order has filled is counted up to 2^53 - 1 and no further (D87) | `test/engine/borders.test.ts` > "what an order has filled is counted up to the largest number and no further, and an amend that asks for that much ends the order (D87)" |
| R28 | A market whose amends say what should be left gives every answer and every hash that the version of then gave (D87) | `test/storage/olderAmends.test.ts` > "gives the answers and the state hashes that the older version gave, after every event" |

## Feed rules

| ID | Rule | Checked by |
|---|---|---|
| F1 | Per event: Trades first, then L2 changes best -> worst (D16) | `test/marketdata/feed.prop.test.ts` > "emits trades first, then L2 changes best -> worst" |
| F2 | A client rebuilt from the feed equals the engine book aggregated to L2 (D16) | `test/marketdata/feed.prop.test.ts` > "client L2 equals the engine book aggregated to L2 after every event" |
| F3 | Every Trade matches a Fill; feed seq has no gaps (D16) | `test/marketdata/feed.prop.test.ts` > "every Trade matches a Fill, and feed seq has no gaps" |
| F4 | A gap or duplicate makes the client stale until resync (D16) | `test/marketdata/feed.prop.test.ts` > "a dropped message makes the client report the gap and go stale" |
| F5 | Rejected commands publish nothing on the feed | `test/stories/pipeline.stories.test.ts` > "P2. rejected commands get a seq but publish nothing on the feed" |
| F6 | publish lists changed levels best -> worst whatever order its inputs are in | `test/marketdata/feed.prop.test.ts` > "publish lists changed levels best -> worst even when the input order is mixed" |
| F7 | The client keeps every Trade in feed order | `test/marketdata/feed.prop.test.ts` > "the client keeps every Trade in order" |
| F8 | A Fill from an Amend is published with the amended order's side as aggressor | `test/stories/pipeline.stories.test.ts` > "P4. an amend that crosses publishes Trades with the amended order's side; STP cancels move L2" |
| F9 | L3 feed: Trades, then OrderRemoved, OrderReduced, OrderAdded; a moved order is Removed + Added (D36) | `test/projection/projections.test.ts` > "example: add, partial fill (reduce), amend to a new price (remove + add), cancel" |
| F10 | An L3 client rebuilds the engine book exactly (ids, FIFO, qty); its L2 equals the L2 client's (property) | `test/projection/projections.test.ts` > "L3 client book equals the engine book (ids, FIFO, qty) after every event; its L2 equals the L2 client's" |
| F11 | L3 seq has no gaps; every L3 Trade matches a Fill; a gap makes the client stale | `test/projection/projections.test.ts` > "L3 seq has no gaps; every Trade matches a Fill; a gap makes the client stale" |
| F12 | The L3 client's level totals and lookups agree with its order lists and the engine's book (property) | `test/marketdata/l3.prop.test.ts` > "top(n) is the first n levels of l2(); order() and ordersAt() agree with book() (property)" |

## Live server rules (D58)

| ID | Rule | Checked by |
|---|---|---|
| N1 | Every client ends with the server's state, whatever it asks for and when, also if the server loses its power (property) | `test/server/replica.prop.test.ts` > "all of them end with the server's state, whatever they ask for and when" |
| N2 | A client notices an event that is missing, changed or in the wrong place (property) | `test/server/replica.prop.test.ts` > "a client notices an event that is missing, changed or from somewhere else" |
| N3 | A client whose last event is not in the server's log is told so | `test/server/market.test.ts` > "goes on after the event that the client names, if it is really an event of this log" |
| N4 | A name belongs to whoever took it first, and its token brings it back | `test/server/market.test.ts` > "a name belongs to whoever took it first, in any spelling, and its token brings it back" |
| N5 | A token is only good if this server made it | `test/server/market.test.ts` > "a token is only good if this server made it, and nothing about it was changed" |
| N6 | Orders, ids, names and tokens survive a power cut | `test/server/market.test.ts` > "the market goes on after a power cut: orders, ids, names and tokens are all there" |
| N7 | The server gives a new order its id and participant; the sender can't choose them | `test/server/market.test.ts` > "the server gives a new order its id and participant, and the sender can't choose them" |
| N8 | Only the owner can cancel or amend an order | `test/server/market.test.ts` > "only the owner can cancel or amend an order" |
| N9 | Only the operator can change the phase or the risk limits | `test/server/market.test.ts` > "only the operator can change the phase or the limits" |
| N10 | What the server refuses is not in the log and uses up no id | `test/server/market.test.ts` > "what is not a valid command is refused and is not in the log" |
| N11 | The number of commands of one trader is limited, for each trader alone | `test/server/market.test.ts` > "a trader can send some commands at once and then so many a second; the house is not limited" |
| N12 | Two traders on two connections trade with each other, and both have the server's state | `test/server/http.test.ts` > "two traders on two connections trade with each other, and both have the server's state" |
| N13 | A client that has everything gets the next event as soon as it happens | `test/server/http.test.ts` > "a client that has everything waits, and gets the next event as soon as it happens" |
| N14 | A client that has gone does not wait any more | `test/server/http.test.ts` > "a client that goes away does not wait any more" |
| N15 | After a disk error nothing is accepted until the market is opened again (D49) | `test/server/market.test.ts` > "after a disk error nothing is accepted until the market is opened again" |
| N16 | Only one server at a time can have a market; the lock of a killed one does not count | `test/server/lock.test.ts` > "only one server at a time can have a market, and two markets do not disturb each other" |
| N34 | That is so under every name of the directory and with every folder for temporary files (D64) | `test/server/lock.test.ts` > "another name for the directory does not help, and neither does another place for temporary files (B17)" |
| N35 | A market whose log has a second name is not opened (D64) | `test/server/lock.test.ts` > "a market whose log is a link, or has a second hard link, is not opened: the other name could be in another market (B17)" |
| N36 | Of two servers that start at the same moment after a crash one gets the market (D64) | `test/server/lock.test.ts` > "if two servers start at the same moment after one was killed, one of them gets the market (B18)" |
| N37 | `serve`, `recover` and `simulate --dir` keep each other out, as real processes (D64) | `test/cli/programs.test.ts` > "while a server runs, no other program gets its market, not even through a link; after a kill the next one does" |
| N38 | They all refuse a damaged market with a message and exit code 2; `recover --accept-loss` goes on (D63) | `test/cli/programs.test.ts` > "is refused by every program, with a message and without a change; --accept-loss goes on and keeps what it cuts off" |
| N39 | The server says what recovery has cut off or not used (D63) | `test/cli/programs.test.ts` > "a write that was cut short does not stop the server; it says what it has cut off" |
| N40 | A program that writes a new file does not empty the log of a market with it (D64) | `test/cli/programs.test.ts` > "no program empties the log of a market because it was told to write to that file" |
| N41 | Any part of the log can be asked for, but only the newest records are in memory (D67) | `test/server/history.test.ts` > "holds between RECENT and twice as many of them in memory" |
| N42 | An old record that can't be read any more is never sent, and the market goes on without it (D67) | `test/server/http.test.ts` > "is said to whoever asks for it; everybody else goes on, and a command that got in is never said to be lost" |
| N43 | The older a market is, the less often its state hash is computed, so that its share of the work stays the same (D68) | `test/server/growth.test.ts` > "is always the first interval times a power of two, and the ids that are hashed per event stay below a limit" |
| N44 | A token is good for requests for an hour, and for 30 days for getting a new one (D75) | `test/server/names.test.ts` > "is good for requests for an hour, and then for 30 days for one thing: to get a new one" |
| N45 | No part of a token can be changed, and a proof of the old kind is no proof of a new token (D75) | `test/server/names.test.ts` > "no part of it can be changed, and nothing else that this server signs can be used as one" |
| N46 | Nobody can be a trader of the house or of an old log, even with the right key (D75) | `test/server/names.test.ts` > "is never good for the traders of the house or of old logs, even with the right key" |
| N47 | A name with a command in the log stays with its owner, also after a restart (B31) | `test/server/names.test.ts` > "that somebody has used is his, also after a restart: a stranger can't take it, and his old tokens are still good (B31)" |
| N48 | A power cut at any moment leaves a name with one owner (D75) | `test/server/names.test.ts` > "a power cut at any moment of a first command leaves a name with one owner" |
| N49 | A name that nobody uses is free again (B32) | `test/server/names.test.ts` > "names that nobody uses can't keep others out for ever (B32)" |
| N50 | All tokens of a name can be made worthless, and that lasts (D75) | `test/server/names.test.ts` > "can be cleared of all tokens that are around, by its owner or by the operator, and that lasts" |
| N51 | Tokens of older versions end 30 days after the first start of this one (D75) | `test/server/names.test.ts` > "tokens of older versions are good for 30 days after the first start of this one, however often it starts" |
| N52 | Without a good token nothing can be read or sent (D75, D77) | `test/server/attacks.test.ts` > "without a token, or with one that is forged, too old or taken back, nothing can be read or sent" |
| N53 | A token opens only what its owner may do (D75) | `test/server/attacks.test.ts` > "a good token opens only what its owner may do; being the operator is a second question" |
| N54 | Whoever waits with a token that is taken back does not get the news (D75) | `test/server/attacks.test.ts` > "whoever waits with a token that is taken back is told at once, and does not get the news" |
| N55 | A request that is sent again counts once; a server that others can reach wants a ref for that (D59, D77) | `test/server/attacks.test.ts` > "a command that is sent again counts once; on a server that others can reach every command needs a ref for that" |
| N56 | The server answers only under names that it was told (B34) | `test/server/attacks.test.ts` > "under a name that the server was not told there is nothing, not even the page (DNS rebinding)" |
| N57 | The page of another site can change nothing (D77) | `test/server/attacks.test.ts` > "a browser on the page of another site can change nothing here, whatever it has got hold of" |
| N58 | The page runs only its own scripts and can't be shown in another one (D77) | `test/server/attacks.test.ts` > "the page may only run its own scripts, talk to its own server, and not be shown in another page" |
| N59 | A request that is not right is refused with a reason and changes nothing (D77) | `test/server/attacks.test.ts` > "are refused with a reason, change nothing, and never end the server" |
| N60 | What is in the log is a valid command of whoever sent it, or nothing is (random requests, fixed seed) | `test/server/attacks.test.ts` > "thousands of random ones do the same: what is in the log is a valid command of whoever sent it, or nothing is (fixed seeds)" |
| N61 | No refusal has a secret or an inner detail in it (D77) | `test/server/attacks.test.ts` > "no answer to a refused request has a secret or an inner detail in it" |
| N62 | A field that is there twice is refused, however it is spelled (B35) | `test/server/strictJson.test.ts` > "refuses a field that is there twice, on any level and in any spelling" |
| N63 | One client can't take all places, connections, or the time of the others (D76, B33) | `test/server/attacks.test.ts` > "places for waiting: a trader has some of his own, an address some more, and all are given back" |
| N64 | A body without an end is cut off (B33) | `test/server/attacks.test.ts` > "a body without an end is cut off, one that is only too long gets an answer (B33)" |
| N65 | Slow clients are disconnected (D76) | `test/server/attacks.test.ts` > "headers and bodies that come slowly, and answers that nobody takes, do not keep a connection for ever" |
| N66 | x-forwarded-for is only believed if a proxy was announced (D77) | `test/server/attacks.test.ts` > "without a proxy that was announced, x-forwarded-for is not believed" |
| N67 | The server does not start with settings that are missing or make no sense (D77) | `test/cli/serveSafely.test.ts` > "without what it needs the server does not start, makes no market, and does not repeat a secret" |
| N68 | No secret is printed or can be read by others (B36) | `test/cli/serveSafely.test.ts` > "is in none of the lines that the server prints, and in no file that others can read" |
| N69 | Nothing is written through a link that somebody else has made (D77, B52) | `test/cli/serveSafely.test.ts` > "nothing is written through a link that somebody has put there" |
| N70 | Too many connections do not take the files of the market (B33) | `test/cli/serveSafely.test.ts` > "too many connections are closed, and the market goes on: orders, snapshots and a restart (B33)" |
| N71 | Every ref is known for ever, also after a restart, whoever sent it and with what command (D80) | `test/server/refTable.test.ts` > "knows every ref of every kind of command, whoever sent it and whether a snapshot has it or not%s" |
| N72 | Refs with the same hash are told apart by the log (D80) | `test/server/refTable.test.ts` > "asks for every command with the same hash, and the newest one that is right counts" |
| N73 | A page that begins with a state stays the same as one that has every event (D81) | `test/server/startState.test.ts` > "is the state after some event, and a copy that begins with it stays the same as one that has every event (random markets, all kinds of commands)" |
| N74 | A state with anything changed is refused, and a wrong one is found by replaying everything (D81) | `test/server/startState.test.ts` > "a wrong state is found by a copy that replays everything" |
| N75 | The state is for traders only, like the log (D81) | `test/server/stateOverHttp.test.ts` > "is for traders only, like the log, and has no fields" |
| N76 | Many newcomers do not hold up orders (D82, B37) | `test/server/newcomers.test.ts` > "are told of at once if they are few, and together if they are many" |
| N77 | Nobody can send the amend of older logs any more; whoever does is told what to send (D87) | `test/server/amend.test.ts` > "is refused with a text that says what to send instead, and nothing is written" |
| N78 | In an older log it means what it always meant, and a repeat of one from before the update is answered as before (D59, D87) | `test/server/amend.test.ts` > "means in an older log what it always meant, and whoever has sent it before the update hears that it is there" |
| N79 | The page sends only what was changed in the form since it was opened (B46) | `test/web/amend.test.ts` > "sends only what was changed, whatever has been filled since it was opened (B46)" |
| N80 | The name of a trader is in `names.key` and in no other file of the market, and in nothing that others get (D91) | `test/server/pseudonyms.test.ts` > "is in names.key and in no other file, whatever he and the operator do, and in nothing that others get" |
| N81 | A trader's pseudonym stays the same after a crash, and the log replays to the same state (D91) | `test/server/pseudonyms.test.ts` > "belongs to a pseudonym that says nothing about it, stays the same after a crash, and replays to the same state" |
| N82 | A name that changes hands gets another pseudonym (D91) | `test/server/pseudonyms.test.ts` > "gets a new pseudonym when somebody else takes it, because nobody has used it: the two have nothing to do with each other" |
| N83 | No two traders have the same pseudonym, and nobody can choose one as their name (D91) | `test/server/pseudonyms.test.ts` > "can't look like a pseudonym, and a pseudonym is drawn again if somebody has it" |
| N84 | A command of the operator with a name in place of the pseudonym is refused, and the answer has the right one (D91) | `test/server/pseudonyms.test.ts` > "never gets into the log by a mistake of the operator, nor by one of this program" |
| N85 | A log from before D91 keeps every byte, its traders keep their names, and only newcomers get a pseudonym (D91) | `test/server/pseudonyms.test.ts` > "keeps every byte of its log; its traders go on under their names, and only who comes now gets a pseudonym" |
| N86 | A new key for the names keeps the pseudonyms (D91) | `test/server/pseudonyms.test.ts` > "keeps the pseudonyms when there is a new key: all tokens are worthless, and the operator still knows whose orders they are" |
| N87 | A market whose `names.key` is lost opens all the same, and a stranger who takes a name gets nothing of its former owner (D91) | `test/server/pseudonyms.test.ts` > "if it is lost the market opens all the same; then nobody knows the names, and the operator can give out a pseudonym's token" |
| N88 | Only the operator can ask whose pseudonym is whose (D91) | `test/server/pseudonyms.test.ts` > "is told to the operator, and to nobody else: not to the trader himself, not with a wrong key, and not when the log is open to everybody" |
| N89 | With three machines every one of them knows the names, and none has them in its log or its snapshots (D91) | `test/cluster/member.test.ts` > "stands on every machine only in names.key and in the journal, also on an empty one that takes the place of another; in the log is the pseudonym (D91)" |
| N90 | A halted market is alive and ready, a closed one is alive and not ready; both questions are answered under every host name (D93) | `test/server/metrics.test.ts` > "alive and ready are two questions, for everybody and under every name; a halted market is ready, a closed one is not" |
| N91 | The numbers need a key of their own or the operator's, and that key opens nothing else (D93) | `test/server/metrics.test.ts` > "the numbers need a key: one that is good for nothing else, or the operator's; a trader's token is none" |
| N92 | The numbers say nothing about a trader, and no request can make them longer (D93) | `test/server/metrics.test.ts` > "say nothing about a trader, and no request can make them longer" |
| N93 | What is counted is what the log says, and recovery counts nothing again (D93) | `test/server/metrics.test.ts` > "is what the log says, worked out by somebody who only has the log; recovery counts nothing again" |
| N94 | How long the disk needs is measured, also when it fails, and how much the next start has to replay (D93) | `test/server/metrics.test.ts` > "says how much the next start has to replay, and how long the disk needs, also when it fails" |
| N95 | Every line is as the format wants it (D93) | `test/server/metrics.test.ts` > "has a line about each metric and then its numbers; a histogram counts what is at most so large" |
| N96 | Every number is in the guide, and the guide names no other one (D93) | `test/server/metrics.test.ts` > "everything is in the guide, and nothing in the guide is made up" |
| N97 | A machine of a cluster is ready if it leads and reaches another one, or if it knows who leads (D93) | `test/cluster/runner.test.ts` > "follows from who leads and who can be reached, and its numbers say how far the others are" |
| N98 | The key for the metrics is not the operator's and can't be guessed (D93) | `test/server/config.test.ts` > "the key for the metrics has to be as good, and another one than the operator's: whoever only watches must not be able to stop the market (D93)" |
| N99 | The real program answers all three, and prints the key nowhere (D93) | `test/cli/serveSafely.test.ts` > "hears that it is alive and ready, reads its numbers with the key for that, and the key is printed nowhere" |
| N100 | A trader who has not asked for the timer keeps their orders however long they are gone (D94) | `test/server/absent.test.ts` > "keeps his orders for ever if he has not asked for anything" |
| N101 | A trader who has asked for it loses them when the time is over, not earlier and once; the others keep theirs, and the log says why (D94) | `test/server/absent.test.ts` > "loses them when his time is over, not earlier and once; the others keep theirs, and the log says that he was gone" |
| N102 | For any times and orders: nobody loses an order who was heard in time, and nobody keeps one two seconds after it (D94) | `test/server/absent.test.ts` > "whatever the times are: nobody loses an order who was heard in his time, and nobody keeps one two seconds after it (fixed seeds)" |
| N103 | The time in which the program itself stood still does not count (D94) | `test/server/absent.test.ts` > "is not gone because this program stood still: in that time it could hear nobody" |
| N104 | The timer can cancel only where the trader could (D94) | `test/server/absent.test.ts` > "can lose nothing in the part of an auction in which nobody can cancel; when it is over the rest is cancelled" |
| N105 | A cancel that does not get through is sent again, and never two at the same moment (D94) | `test/server/absent.test.ts` > "if the cancel does not get through, it is sent again, but never two at the same moment" |
| N106 | The setting survives a crash, and after it everybody has their whole time again (D94) | `test/server/absent.test.ts` > "is known after a crash; whoever counts from then on gives him his whole time again" |
| N107 | The setting belongs to the trader and not to the name (D94) | `test/server/absent.test.ts` > "belongs to him and not to the name: it survives new tokens and a new key, and nobody inherits it" |
| N108 | On three machines only the leader counts; it hears from the others who is there, and the next leader knows who has asked (D94) | `test/server/absent.test.ts` > "only the leader counts; the others tell it whom they have heard; and the next leader knows who has asked, and gives everybody his time again" |
| N109 | Somebody whom another machine has heard at the last moment keeps their orders (D94) | `test/server/absent.test.ts` > "somebody who is heard at the last moment by another machine keeps his orders, although the leader hears of it when his time is over" |
| N110 | Only the trader can set it; every request with their token is a sign of life, the end of a long wait is none (D94) | `test/server/absent.test.ts` > "a trader asks for it himself, for himself; what makes no sense is refused; and every request with his token is a sign of life, but not the end of a long wait" |
| N111 | The same with three machines and real connections (D94) | `test/cluster/runner.test.ts` > "tells the leader whom it has heard, and only the leader cancels the orders of somebody who is gone (D94)" |
| N112 | The same with the real program, which was killed in between (D94) | `test/cli/serveSafely.test.ts` > "loses his orders if he has asked for it, also when the server was killed in between; the numbers say so" |
| N113 | A password is kept as a salted scrypt hash, and only the right one matches (D95) | `test/server/passwords.test.ts` > "is kept as a salted scrypt hash with its setting, and never twice the same; only the right one matches" |
| N114 | A record with another setting still works, a damaged one lets nobody in (D95) | `test/server/passwords.test.ts` > "is the same however a letter is written; a record with another setting still works; and a damaged one, or none, is a no and no error" |
| N115 | A password has 15 to 128 characters of any kind, and is none that everybody would try first (D95) | `test/server/passwords.test.ts` > "has 15 to 128 characters of any kind, and is not one that everybody would try first" |
| N116 | A name with a password is taken for good at once (D95) | `test/server/passwords.test.ts` > "is taken for good at once, also after a restart and without a command in the log; a new password or a sign-out ends all tokens" |
| N117 | The record is only in `names.key`, in one line with the claim, so a power cut leaves the old one or the new one (D95) | `test/server/passwords.test.ts` > "the record is only in names.key, in one line with the claim: cut off by a power cut, the password before it is still there" |
| N118 | Passwords outlive a new key for the names (D95) | `test/server/passwords.test.ts` > "outlives a new key for the names, also for a trader who is in the log with his name (D91)" |
| N119 | Nobody inherits a password with a name (D95) | `test/server/passwords.test.ts` > "whoever takes a name that somebody has given up gets nothing of its password" |
| N120 | Whoever signs in on another computer is the same trader (D95) | `test/server/passwords.test.ts` > "somebody makes an account, comes back from another computer with his password, and is the same trader" |
| N121 | Every wrong sign-in gets the same answer (D95) | `test/server/passwords.test.ts` > "a wrong password, a name that nobody has, one without a password, a pseudonym and a trader of the house all get the same answer" |
| N122 | Nobody can register a name that somebody has, and of two at the same moment one gets it (D95) | `test/server/passwords.test.ts` > "nobody can register a name that somebody has, a pseudonym, or one of the house; a password that is easy to guess is refused, and then nothing is taken" |
| N123 | Only the trader sets their password, and not with a stolen token alone (D95) | `test/server/passwords.test.ts` > "only the trader himself sets his password. A stolen token is not enough to change it, and a change signs out everybody else" |
| N124 | If the operator takes back the tokens of a trader, the password is gone, too (D95) | `test/server/passwords.test.ts` > "the operator takes back the tokens of somebody, and the password with them; the trader comes in again only with the token that the operator hands him" |
| N125 | The operator decides who gets a new name, and whoever has one can always come back (D95) | `test/server/passwords.test.ts` > "the server says who gets a new name, and keeps to it; whoever has one can always come back" |
| N126 | Wrong passwords for a name are limited, from wherever they come, and whoever is signed in does not notice (D95) | `test/server/passwords.test.ts` > "has ten wrong ones for a name at once and then one a minute, from wherever he comes; whoever is signed in does not notice" |
| N127 | Passwords from one address are limited (D95) | `test/server/passwords.test.ts` > "from one address gets thirty tries at once, whatever the names are; a change of the password counts, too" |
| N128 | Passwords can't keep the server busy, and orders do not wait for them (D95) | `test/server/passwords.test.ts` > "can't keep the server busy: one password is hashed after the other, the line is short, and orders do not wait for it" |
| N129 | A password that is changed or taken back while it is checked lets nobody in (D95) | `test/server/passwords.test.ts` > "does not get in with a password that was changed, or taken back, while it was checked" |
| N130 | On three machines an account counts when two disks have it, and every machine knows the password (D95) | `test/server/passwords.test.ts` > "an account counts when two disks have it, every machine knows the password, and the next leader does, too" |
| N131 | While a new claim is on its way there is no second one, so somebody whose tokens are being revoked can't come back with it (D95) | `test/server/passwords.test.ts` > "while a new claim is on its way there is no second one: whoever is being put out can't come back with it" |
| N132 | No file and no line that the server prints has a password in it (D95) | `test/cli/serveSafely.test.ts` > "stand in no file and in no line that the server prints; the account is there after a crash, and --accounts says who gets a name" |
| N133 | Over plain HTTP no password is taken from another computer (D95) | `test/cli/serveSafely.test.ts` > "are not taken from another computer over plain http" |
| N134 | Without a name one sees phase, halt, last price, all lots at each price and the last trades, and nothing else (D96) | `test/server/publicData.test.ts` > "is this and nothing else: phase, halt, last price, all lots at each price, and the last trades" |
| N135 | That something was refused, or came and went, can't be seen from outside (D96) | `test/server/publicData.test.ts` > "does not change, and says nothing, when something happens of which nobody else may know" |
| N136 | What everybody sees is the book of the engine at that moment (D96) | `test/server/publicData.test.ts` > "is the book of the engine at every moment, in markets of all kinds (fixed seeds); orders that wait for an auction only count in its price" |
| N137 | It has the best twenty prices of each side and the last fifty trades (D96) | `test/server/publicData.test.ts` > "shows the best twenty prices of each side and the last fifty trades, however many there are" |
| N138 | It does not depend on who trades (D96) | `test/server/publicData.test.ts` > "two markets in which the same is on offer look the same, whoever trades there and whatever was refused" |
| N139 | It is made four times a second at most, and the last change is always in it (D96) | `test/server/publicData.test.ts` > "is made four times a second at most, and the last change is always in it" |
| N140 | After a restart nobody waits for news of the server before (D96) | `test/server/publicData.test.ts` > "goes on after a restart with the book and the last price; the trades from before are not in it, and nobody waits for news of the old one" |
| N141 | It opens nothing else, and a trader sees the same there (D96) | `test/server/publicData.test.ts` > "answers without a name, and that opens nothing else; a trader sees the same there" |
| N142 | It is closed unless the operator wants it (D96) | `test/server/publicData.test.ts` > "is closed unless the operator wants it" |
| N143 | Whoever waits for it takes no place from a trader (D96) | `test/server/publicData.test.ts` > "only so many can wait, one address has less, and that takes no place from the traders" |
| N144 | The real program shows it only with `--public-data` (D96) | `test/cli/serveSafely.test.ts` > "is there for everybody only with --public-data, on a server that others can reach, too" |
| N145 | Nobody can open the debugger of a server from outside, also on Windows (B53) | `test/cli/serveSafely.test.ts` > "the debugger does not open when somebody sends its signal ($way)" |
| N146 | Nobody sets a password with a token that was taken back, at whatever moment that was (D95, B48) | `test/server/passwords.test.ts` > "does not set a password with a token that was taken back, at whatever moment that was" |
| N147 | While a password is hashed the server goes on with everything else (D95) | `test/server/passwords.test.ts` > "is hashed beside the server, and not in its way" |
| N17 | A request that makes no sense, or that ends in the middle, does no harm | `test/server/http.test.ts` > "a request that makes no sense, or that ends in the middle, does no harm" |
| N18 | The house keeps orders on both sides and sends nothing that the engine refuses | `test/server/house.test.ts` > "keeps a two-sided market for a long time, with trades, a moving price, and no order that is refused" |
| N19 | The house leaves the orders of the others alone | `test/server/house.test.ts` > "puts its own orders next to the ones of the others, and does not touch theirs" |
| N20 | The key of the tokens is written completely or not at all | `test/server/market.test.ts` > "a power cut while the key is written leaves the whole key or none" |
| N21 | The number of clients that wait at a time is limited | `test/server/http.test.ts` > "only so many clients can wait at a time" |
| N22 | The ones who wait are told when another trader comes | `test/server/market.test.ts` > "the ones who wait are told when somebody comes, but not that somebody is still there" |
| N23 | A client that does not know how many traders there are, for example after a lost connection, gets an answer at once | `test/server/http.test.ts` > "the answer also comes at once if the client does not know how many traders there are" |
| N24 | A command with a ref is in the log at most once, and every repeat gets the seq of the first one, whatever is sent and whenever the power goes (property) (D59) | `test/server/refs.test.ts` > "whatever several traders send, whenever they repeat it, and when the power goes: a ref is in the log at most once, and every repeat gets the seq of the first one (property)" |
| N25 | That is so for every kind of command, also if the engine's answer was a rejection (D59) | `test/server/refs.test.ts` > "with the same ref: nothing happens, and the answer is the seq of the first one, for every kind of command" |
| N26 | A ref can't be used for another command; the ones of other traders and of refused commands are free (D59) | `test/server/refs.test.ts` > "another command with the same ref is refused, but a ref of somebody else is free, and so is the one of a refused command" |
| N27 | A repeat gets its answer also after a power cut, and also when the limit is reached (D59) | `test/server/refs.test.ts` > "gets its answer also after a power cut, and also when the limit is reached" |
| N28 | A market from before there were refs opens with all its orders, names and tokens (D59) | `test/server/refs.test.ts` > "opens with all its orders, names and tokens, and goes on" |
| N29 | The server does not touch the market of an older version, but says how to go on with it (D59) | `test/server/folder.test.ts` > "is not the one of older versions; a market there is not opened, but the message says how to copy it" |
| N30 | A command that is sent through a bad network is in the log at most once, and what its sender is told is true, also after the last late copy has arrived (property) (D60) | `test/server/sender.test.ts` > "a command is in the log at most once, and what its sender is told is true, also after the last late copy has arrived (property)" |
| N31 | The refs and the rule about "too fast" are needed for that: without them the same test finds double orders and wrong refusals (D60) | `test/server/sender.test.ts` > "if too fast were a final answer, some orders that were called refused would be in the log" |
| N32 | Without a definite answer a command is sent again after a pause, but not after ten seconds (D60) | `test/server/sender.test.ts` > "sends again after 0.5, 1, 2 and 4 seconds, and gives up after 10" |
| N33 | Only what the server says about the command itself is a definite answer (D60) | `test/server/sender.test.ts` > "everything else says nothing: a server that can't go on, a page from somewhere in between, an empty answer" |
| N148 | Orders that wait together are one write and one fsync, and everybody gets his own answer (D98) | `test/server/group.test.ts` > "orders that wait together are one write and one fsync, and everybody gets his own answer" |
| N149 | The market and its log are the same with and without a shared fsync (D98) | `test/server/group.test.ts` > "the market and its log are the same with both" |
| N150 | Nobody hears of an order before it is on the disk, also with a shared fsync (D98) | `test/server/group.test.ts` > "nobody hears of an order before it is on the disk: not its sender, and nobody who waits for news" |
| N151 | If a shared fsync fails, no order of the group is confirmed, and the market stops (D39, D98) | `test/server/group.test.ts` > "if the fsync fails, nobody gets a yes, nobody is told, and the market stops" |
| N152 | After a power cut in a group, everything that was confirmed is there (D98) | `test/server/group.test.ts` > "a power cut after any number of bytes of a group: what was confirmed is there, and the market opens by itself" |
| N153 | A hole in a group is taken for damage: the operator decides, and nothing that was confirmed is lost (D63, D98) | `test/server/group.test.ts` > "if a power cut leaves a hole in a group, the start asks the operator, and nothing that was confirmed is lost" |
| N154 | An order never gets into the log after its trader took back the token that it came with, also with a shared fsync (D98) | `test/server/group.test.ts` > "an order that came before its trader took all tokens back is written before that, and never after it" |

## Three machines at work (D83 to D86)

`npm run serve -- --cluster` runs one market on three machines. The guide and the promises are in docs/cluster.md. The simulator and the search try these rules in orders that
nobody thinks of: `npm run cluster:sim`.

| ID | Rule | Test |
|---|---|---|
| Z1 | An order is confirmed only when it is on two disks, and nobody sees it before (D83) | `test/cluster/member.test.ts` > "is confirmed when it is on two disks, and nobody sees it before that" |
| Z2 | A leader without followers confirms nothing (D83) | `test/cluster/member.test.ts` > "is not confirmed as long as the leader is alone, and by nobody else than the leader" |
| Z3 | An order counts once: on its way, confirmed, and at the next leader (D59, D83) | `test/cluster/member.test.ts` > "counts once, however often it comes: while it is on its way, after it was confirmed, and to the next leader" |
| Z4 | What was not confirmed when the leader changed is said to be unknown, and can be sent again (D84) | `test/cluster/member.test.ts` > "whose leader is replaced before it is confirmed: the sender hears that nobody knows, and the next leader takes it once" |
| Z5 | A machine votes once in a term, durably, and only for somebody with as much (D83) | `test/cluster/member.test.ts` > "is given once in a term, is on the disk before it is given, and goes only to somebody with as much" |
| Z6 | Asking if an election can be won changes nothing, and a late vote counts for its own term only (D84) | `test/cluster/member.test.ts` > "that comes late is for its own term only, and the first question changes nothing" |
| Z7 | An old leader confirms nothing, and nobody leads after a start (D83) | `test/cluster/member.test.ts` > "confirms nothing any more, stops when it hears of the new term, and is a follower after every start" |
| Z8 | Entries of older terms are committed only together with one of the own term (D83) | `test/cluster/member.test.ts` > "can't use what somebody had before: entries of an older term are committed only with one of its own" |
| Z9 | Only the answer to the last question counts (B38) | `test/cluster/member.test.ts` > "count only for the question that was asked last, also after a restart (B38)" |
| Z10 | A changed entry is noticed and asked for again | `test/cluster/member.test.ts` > "with a changed entry are used up to there, and the rest is asked for again" |
| Z11 | An empty machine does not vote, count or follow before it knows both others and has everything (D83) | `test/cluster/member.test.ts` > "does not vote or count before it has everything, and first hears from both others which terms there are" |
| Z12 | A machine that is far behind gets events from the log, and a crash in the middle does no harm (D86) | `test/cluster/member.test.ts` > "gets the events from the log if the journal does not go back that far, also after a crash in the middle (snapshots of its own, D86)" |
| Z21 | A machine that is taking events may vote, but not lead (B42) | `test/cluster/member.test.ts` > "may vote while it takes events from the leader, but not lead (B42)" |
| Z22 | Old events come in pieces, each with one write and one fsync, and give the same market (D86) | `test/cluster/manyAtOnce.test.ts` > "many events at once are one fsync, and give the same market, files and hashes as one after the other" |
| Z23 | A vote goes to nobody who has less: first the term of the last entry counts, then the number of entries (D83) | `test/cluster/rules.test.ts` > "goes to nobody who has less: an older last term, or the same one and fewer entries" |
| Z24 | A leader that has just begun takes nothing before an entry of its own term is confirmed (D84) | `test/cluster/leaderDesk.test.ts` > "takes nothing if it does not lead, or has only just begun, and says which" |
| Z25 | A command that comes twice is answered when the first one is confirmed, and not earlier (D59, D84) | `test/cluster/leaderDesk.test.ts` > "answers a command that comes twice when the first one is confirmed, and not earlier" |
| Z26 | What was on its way is forgotten when somebody else leads, and no later answer is about it (D84) | `test/cluster/leaderDesk.test.ts` > "are forgotten: their senders hear once that nobody knows, and a later answer is never about an old one" |
| Z27 | If the leader has something else where something is committed here, this machine changes nothing and stops (D86) | `test/cluster/rules.test.ts` > "never touches what is committed: then somebody has another history, and this machine stops" |
| Z28 | What a machine reads from its journal it makes durable, before it promises anything with it (D86) | `test/cluster/journal.test.ts` > "makes durable what it reads: it can come out of the cache of a system that has not written it yet" |
| Z29 | Commands that wait do not hold up the protocol, and nobody waits longer than they want (D85, B44, B54) | `test/cluster/link.test.ts` > "for questions is there also if many commands wait for their confirmation, and nobody waits longer than he wants" |
| Z30 | If an order is not confirmed in time, the sender hears that nobody knows, and never that it is confirmed; with the same ref it counts once (D59, D84) | `test/cluster/silent.test.ts` > "takes orders as long as they ask, however long ago the election was, and does not call confirmed what is only on its own disk" |
| Z31 | The same if nobody leads, or if the leader breaks off (D84) | `test/cluster/silent.test.ts` > "says that there is no leader, or that it is not known if an order is confirmed, but never that it is" |
| Z32 | A vote counts only from the machine that gives it, and a machine begins no term that nobody would vote for (D84, D85) | `test/cluster/silent.test.ts` > "gets votes only from the machines that give them, begins nothing that it can't win, and says why" |
| Z33 | A machine believes nobody who speaks for somebody else (D85) | `test/cluster/silent.test.ts` > "believes nobody who speaks for somebody else" |
| Z34 | A follower leaves a frozen leader as soon as there is another one, and the old one finds out by itself (D84) | `test/cluster/silent.test.ts` > "leaves a leader that is frozen as soon as there is another one; and the old one finds out by itself" |
| Z35 | A claim to a name that is committed holds on every machine, also after a restart (D75, D85) | `test/server/clusterMarket.test.ts` > "takes a claim that is committed: the name is not free any more, here and after a restart, and whoever waits is told" |
| Z36 | A machine that comes back with an old copy of its disk helps nobody to lead who does not have what it had confirmed (D90) | `test/cluster/oldDisk.test.ts` > "does not count before both others have answered: nobody leads with its vote who does not have what it had confirmed" |
| Z37 | It does not vote a second time in a term (D90) | `test/cluster/oldDisk.test.ts` > "does not vote a second time in a term in which it has voted before" |
| Z38 | It does not help a leader that has been replaced to confirm something (D90) | `test/cluster/oldDisk.test.ts` > "does not help an old leader to confirm something, as long as it has not heard from the other one" |
| Z39 | A start with the right disk costs nothing: the machine counts as soon as both others have answered, also after a power cut of all three (D90) | `test/cluster/oldDisk.test.ts` > "after a power cut of all three they tell each other, also those who are unsure themselves" |
| Z40 | Only an answer to this start counts, and only from a machine that can know (D90) | `test/cluster/oldDisk.test.ts` > "does not take the word of a new machine, of one in quarantine, or an answer to a question from before the start" |
| Z41 | If another machine is gone for good, the operator can say that a disk is the newest one (D90) | `test/cluster/oldDisk.test.ts` > "is needed when another machine is gone for good, and then everything goes on" |
| Z13 | A machine with another history does not start or stops for good (D86) | `test/cluster/member.test.ts` > "does not start if its journal knows better, and stops for good if the state hashes differ" |
| Z14 | Without a vote somebody leads only if both others are new (D84) | `test/cluster/member.test.ts` > "may lead without a vote only if both others say that they are new" |
| Z15 | A crash can only cost the write that was not finished, and nobody was told of that (D86) | `test/cluster/journal.test.ts` > "a write that a crash has cut short is cut off, wherever it ends, and what was durable stays" |
| Z16 | A journal with any changed bit is refused, and not cut (D86) | `test/cluster/journal.test.ts` > "every changed bit is noticed: the journal is refused, and no file is changed" |
| Z17 | All promises hold under power cuts, bad networks, full and damaged disks and burnt machines, and everything goes on in the end (D86) | `test/cluster/simulator.test.ts` > "keep all promises, whatever goes wrong, and in the end everything goes on (fixed seeds)" |
| Z18 | Nobody gets in without the key of the pair, and nobody can speak for somebody else (D85) | `test/cluster/link.test.ts` > "does not come about with a wrong key, with the key of another machine, or from another cluster" |
| Z19 | Keys can be changed without a stop (D85) | `test/cluster/link.test.ts` > "goes on while keys are being changed" |
| Z20 | Every machine takes orders, the operator changes the leader, and everything else is refused (D84) | `test/cluster/runner.test.ts` > "begin, take orders at every machine, change the leader, and refuse what is not allowed" |

## Three machines (a model, D61)

The first design, with an operator who does what the machines do themselves now (D84). It is not built like this. The model says what one main machine and two helpers would have to do so that
no confirmed order is lost if one of them burns. Checked in every situation within its bounds: small ones in `npm test`,
larger ones with `npm run machines`. The first rows are the promises, then come the rules.

| ID | Rule | Test |
|---|---|---|
| Q1 | `stays`: a confirmed line stays: every later main has it, at the same place | `test/machines/model.test.ts` > "with all rules no promise breaks, in whatever order things happen" |
| Q2 | `once`: no order is confirmed twice | `test/machines/model.test.ts` > "with all rules no promise breaks, in whatever order things happen" |
| Q3 | `seen`: what others have seen never changes | `test/machines/model.test.ts` > "with all rules no promise breaks, in whatever order things happen" |
| Q4 | `disk`: a machine writes to its disk before it answers. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q5 | `own`: a main confirms nothing before a line of its own period is on two disks. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q6 | `shown`: nobody else sees an order before it is confirmed. Without it `seen` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q7 | `higher`: a machine can be locked only for a newer period than every one that it has seen. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q8 | `lock`: a locked machine refuses everything from older periods. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q9 | `first`: the operator locks two machines first, and compares their logs after that. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q10 | `again`: after the second lock the operator asks the first machine again; if it has been replaced, he starts over. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q11 | `newest`: the new main is the one of the two whose last line is from the newer period; more lines count only if that is equal. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q12 | `one`: only one machine is ever told to begin a period; if it does not answer, it is told again, and never another one. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q13 | `late`: a late answer is used only if the helper's log still ends where it did when it asked. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q14 | `empty`: an empty new machine does not count before it has a whole log. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q15 | `both`: a new machine asks both others for their period, and takes the log of the main of the newest one. Without it `stays` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q16 | `number`: the number of an order is looked up in the whole log, also in lines that are not confirmed yet. Without it `once` breaks | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q17 | The model goes on after trouble: orders are confirmed after a change of the main, and with a new machine in the place of a burnt one | `test/machines/model.test.ts` > "goes on after trouble: orders are confirmed after a change of the main, and when another machine is in the place of the burnt one" |
| Q18 | The search tries every situation once; the names of the machines make no difference | `test/machines/model.test.ts` > "the search tries every situation once, whatever the machines are called (compared with a slow and simple one)" |
| Q19 | A story that it finds is a shortest one | `test/machines/model.test.ts` > "tells what happened step by step, and there is no shorter story" |
| Q20 | If two logs have a line of the same period at the same place, they are the same up to there | `test/machines/model.test.ts` > "if two logs have a line of the same period at the same place, they are the same up to there" |
| Q21 | docs/three-machines.md has the rules of the model, and the stories that it tells today (D62) | `test/machines/design.test.ts` > "every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today" |
| Q22 | The guide for the operator works in the model: every step is possible, and the market goes on (D62) | `test/machines/design.test.ts` > "the guide for the operator, step by step in the model" |

## Is this still the log that was written (D97)

| ID | Rule | Checked by |
|---|---|---|
| C1 | An event that was changed, taken out, put in or moved is noticed at the next start, although every checksum is right; no file is changed (D97) | `test/storage/chain.test.ts` > "wherever it is and whatever it is (fixed seeds)" |
| C2 | A log whose end was cut off is refused. Whoever accepts the loss keeps the heads before it (D97) | `test/storage/chain.test.ts` > "the end cut off is noticed, and there somebody can accept the loss: the heads before it still count, and the old file is kept" |
| C3 | Events that were added to a closed market are noticed (D97) | `test/storage/chain.test.ts` > "more events at the end are noticed if the market was closed" |
| C4 | Whoever makes a new chain is only noticed with a head from another place (D97) | `test/storage/chain.test.ts` > "whoever makes a new one for his log is not noticed by a start, but by somebody who has kept a head in another place" |
| C5 | A start without a chain says so (D97) | `test/storage/chain.test.ts` > "whoever takes it away is not refused, but the start says that there was none" |
| C6 | After a kill only the events behind the last head have none, and the next start gives them one (D97) | `test/storage/chain.test.ts` > "after a kill the events behind the last head have none; from the next start on they have one" |
| C7 | A head is the SHA-256 of the first bytes of the log, so everybody can work it out (D97) | `test/storage/chain.test.ts` > "has the SHA-256 of the log up to an event, so everybody can work it out with other tools" |
| C8 | The chain changes nothing about the log, the snapshots or the state (D97) | `test/storage/chain.test.ts` > "changes nothing about the log, the snapshots, the answers or the state" |
| C9 | There is a head after every hundredth event, at every close, and whenever somebody asks and something is new (D97) | `test/storage/chain.test.ts` > "gets a head every hundred events, with every close, and when somebody asks for one and there is something new" |
| C10 | No head says more than what is on the disk (D97) | `test/storage/chain.test.ts` > "never says more than what is on the disk, whatever the policy is, and orders no fsync of its own" |
| C11 | No power cut makes a log look as if somebody had changed it (D97) | `test/storage/chain.test.ts` > "a power cut at any moment, also in the middle of a head or right after a start, never looks like a change (fixed seeds)" |
| C12 | The same with failed fsyncs and flipped bits (D97) | `test/sim/sim.prop.test.ts` > "the same with a chain over the log (D97): no crash makes it look as if somebody had changed the log, and no head is ahead of it" |
| C13 | Lines of the chain that can't be read are passed over (D97) | `test/storage/chain.test.ts` > "lines of the chain that can't be read are passed over, wherever they are; the others still count" |
| C14 | Older logs get a chain and keep every byte (D97) | `test/storage/chain.test.ts` > "%s gets one, keeps every byte, and gives the same state" |
| C15 | Three machines have the same head, and one whose log was changed does not start (D97) | `test/storage/chain.test.ts` > "all have the same log and so the same head, whoever leads; a machine whose log somebody has changed does not start" |
| C16 | Every program refuses a changed log, and `chain` says where it is and compares it with a head from another place (D97) | `test/cli/programs.test.ts` > "a log that somebody has changed, with all checksums right, is refused by every program; `chain` says where, and compares it with a head from another place (D97)" |
| C17 | `chain` takes the folder of a market or the log in it (B51) | `test/cli/programs.test.ts` > "`chain` takes the folder of a market or the log in it, and finds the heads next to it either way (B51)" |

## Documentation

| ID | Rule | Checked by |
|---|---|---|
| W1 | Every link in the documentation leads to a file, a heading or a test that exists | `test/docs.test.ts` > "every link leads to something that exists" |
| W2 | Every npm command that the documentation names exists | `test/docs.test.ts` > "every npm command exists" |
