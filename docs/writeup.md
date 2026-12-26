# How the matching engine is tested

Sequitur is a small exchange: an order book with a matching engine, an event log, crash recovery, risk
limits and a closing auction ([overview](../README.md)). The matching loop itself is short. This text is about the other
part: how to know that it is right.

Every claim here links to the test, the file or the command that shows it. [Another test](../test/docs.test.ts "every link leads to something that exists") checks that these
links lead somewhere.

## The problem

The rule of an order book fits in one sentence: the best price trades first, and at the same price the order
that came first. Then the questions start.

- An order is changed. Does it keep its place in the queue? [With a smaller quantity it does](../test/stories/amendStp.stories.test.ts "A1. qty decrease at the same price keeps the queue place"), [with a
  bigger one it goes to the back](../test/stories/amendStp.stories.test.ts "A2. qty increase loses priority: the order moves to the tail of its level").
- An order for 10 is changed to 8, and 5 of its lots fill while the change is on its way. How many are left? [Three](../test/stories/amendWhole.stories.test.ts "W1. the fill comes first: of 8 lots in all, 5 are filled, so 3 are left"), because
  8 is the whole order. The first version answered eight, and all of its tests agreed ([bug 46](../BUG_DIARY.md#b46---real-lots-that-were-filled-while-an-amend-was-on-its-way-were-traded-a-second-time)).
- A trader's new order would trade with an older order of the same trader. There are [four answers](../DECISIONS.md#d30---self-match-prevention-stp), and the
  order says which one it wants.
- A fill-or-kill order could fill completely, but the first order it meets is from the same trader. If it asked to
  be cancelled in that case, [it is killed and nothing changes](../test/stories/amendStp.stories.test.ts "T8. FOK with CancelAggressing that would meet its own order first is killed and changes nothing").

A mistake in one of these does not crash anything. The engine just gives a trade to the wrong person. So the
project needs three things: a written answer to every question, a second opinion on every result, and a way to test
the tests.

One decision makes all of this possible. The engine is a function from a state and an event to a new state
and a list of outputs, with [no clock, no randomness and no I/O](../test/purity.test.ts "uses no clock, randomness or I/O"). Every event is in a log, so the same log
always gives the same state, and [a live run and a replay of its log end with the same hash](../test/replay/replay.prop.test.ts "live run -> log -> replay (3 times) gives the same final hash and every checkpoint"). You can check
the sample log yourself:

```bash
npm run replay -- examples/sample.ndjson --every 25 --verify examples/sample.checkpoints.ndjson
```

## A second opinion: the reference book

There are two order books. [The real one](../src/book/orderBook.ts) has price levels, linked lists and an index of all order ids. [The
reference book](../src/reference/referenceBook.ts) keeps all orders in one array and sorts it again for every match. It is slow, and it is so
simple that a reader can check it by eye. It must never be optimised.

Both get the same generated commands, and [after every single command their outputs and their whole books
must be the same](../test/book/book.prop.test.ts "gives identical outputs and snapshots after every command"). If they differ, fast-check removes commands for as long as the difference remains. This was
tried with bugs planted on purpose. When orders at exactly the same price no longer traded (`<` instead of `<=`),
[the report was two commands long](../BUG_DIARY.md#p-c---planted-crossing-check-uses--instead-of--and--instead-of-): one order to buy, one to sell. That is something you can debug on paper.

```mermaid
flowchart LR
  G["generated commands"] --> A["reference book<br/>one array, sorted for every match"]
  G --> B["real book<br/>price levels, linked lists, id index"]
  G --> C["the engine in OCaml<br/>shares only the rules"]
  A --> D{"same outputs,<br/>same book,<br/>same hash?"}
  B --> D
  C --> D
  D -->|"no"| E["drop commands while<br/>they still disagree"]
```

Two things came out of this.

**The generator needs a test too.** The lists of commands could have up to 60 entries, so the books
should have become deep. They did not. By default fast-check keeps lists short whatever the maximum says, and the
tests never saw more than about ten commands ([T1 in the bug diary](../BUG_DIARY.md#t1---test-gap-the-property-tests-never-saw-more-than-about-10-commands)). Nothing was red. Now [a test measures
how long the lists get](../test/gen/commands.test.ts "really make long sequences, not only short ones").

**A reference shares more than you think.** The two books share the types, the engine around them, the log
reader and JavaScript's numbers. A mistake in one of those affects both. So the engine exists [a second time
in OCaml](ocaml.md), where only the rules are the same. `npm run ocaml:diff` sends random logs through both engines
and compares every output and every state hash, byte for byte. The first long runs agreed. With very large
quantities they did not. A total above 2^53 is rounded in JavaScript, and [the auction crashed on four valid
orders](../BUG_DIARY.md#b8---real-an-auction-with-very-large-orders-crashed-the-engine). Both TypeScript books would have agreed on that forever.

## Rules that can't rot

Two books can agree on a wrong answer, and a comparison sees only what the books show. So after every generated
command the tests also check [a list of statements that must always hold](../test/support/invariants.ts): the book is not crossed, no lot appears or disappears, orders at one
price are in arrival order, a fill-or-kill order fills completely or changes nothing, and so on ([the test](../test/book/book.prop.test.ts "hold after every command")). A planted
cancel that forgot to update the total of a price level [was noticed only by this list](../BUG_DIARY.md#p-a---planted-cancel-forgets-to-subtract-from-leveltotalqty), because no output shows that total.

All rules are in one table, [SPEC.md](../SPEC.md). Each row is one rule and the name of the test that checks it.
[Another test reads the table](../test/spec.test.ts "every rule links to an existing test file and test name") and fails if a row names a test that is gone, or if [an invariant is missing
from it](../test/spec.test.ts "lists every invariant from test/support/invariants.ts"). Without that, such a table is wrong after a few weeks.

What the table can't show is whether a test is any good.

## Testing the tests

Mutation testing answers that. A tool changes the code in one small place, for example `<` to `<=`, and runs
the tests. If they still pass, they would not have noticed that bug either. Stryker (`npm run
test:mutation`) does this for TypeScript, and [a small script](../scripts/ocaml-mutants.mjs) for OCaml (`npm run ocaml:mutants`).

It found three kinds of things:

- **A real bug.** One changed line in the log reader made no test fail. The reason was that
  a log line with the command type `toString` [crashed the reader](../BUG_DIARY.md#b1---real-log-reader-crashed-on-command-type-tostring). The code used `in`, which also finds
  names that every JavaScript object inherits.
- **Something nobody looked at.** No test could see the state in which an order rests. An invariant was added
  for it, and [it failed at once](../BUG_DIARY.md#b2---real-a-limit-order-that-traded-on-arrival-rested-as-resting-instead-of-partiallyfilled): an order that had traded on arrival was stored as if it had not.
- **A test that could not fail.** The reference version of the auction used the same tie-break function as
  the real one, so a wrong tie-break was wrong in both. Now [the reference has its own](../src/reference/referenceAuction.ts).

Some changes will always survive, because they make no difference: `<` instead of `<=` where equal values
can't happen. [The notes](mutation-notes.md) say for each one why it can stay.

## Crash recovery

The exchange can be stopped at any moment, even by a power cut, and must come back with the right state.
[How that works](crash-recovery.md#how-recovery-works), in short: every event goes to the log before it is applied, every log record has a
checksum, and from time to time the whole state is written to a snapshot file. After a restart, recovery
cuts off a last write that was not finished, takes the newest snapshot that fits the log, and replays the rest.

The first tests did one bad thing at a time: [cut the log at every position](../test/storage/durability.test.ts "truncating the log at every offset recovers exactly the state of a prefix"), [change one character](../test/storage/durability.test.ts "any changed character is caught by the checksum or the parser"), [lose
everything that was not yet on the disk](../test/storage/durability.test.ts "a crash loses at most what the durability policy allows"). They all passed, and there were still five bugs.

A [simulator](../src/sim/simulator.ts) found them (`npm run sim -- --seeds 500`). It runs the real exchange on a simulated
disk for many steps, and one number, the seed, decides everything: the commands, the power cuts, the failed
writes, the flipped bits, the restarts. A plain in-memory engine gets the same events and knows the right
answer. [The same seed always gives the same run](../test/sim/sim.prop.test.ts "the same seed gives the same run, line by line"), so a failure can be repeated as often as needed.

Most of them needed several bad things in the right order. [The most instructive one](../BUG_DIARY.md#b4---real-a-snapshot-from-a-cut-off-history-came-back-and-gave-a-wrong-state):

```mermaid
flowchart TD
  A["events 1 to 10 are in the log,<br/>a snapshot holds the state after event 10"] --> B["record 6 is damaged"]
  B --> C["restart: the log is cut to events 1 to 5,<br/>and the snapshot is skipped, it is ahead of the log"]
  C --> D["new events 6 to 10 arrive"]
  D --> E["restart: the snapshot says 10, the log has 10,<br/>the snapshot's hash is right"]
  E --> F["recovery loads the state of events<br/>that are not in the log any more"]
```

The hash shows that a file has not changed. It does not show that the file belongs to this history. So when
the log is cut, a snapshot that is ahead of it is now [renamed at once and never used again](../test/storage/durability.test.ts "a snapshot beyond a cut log is set aside for good, so it can't come back when the log has grown past it").

There is a worse mistake in this story, and it stayed hidden at first, because every check was green. Look at the second and third
box again: one record is damaged, and then events 7 to 10 are gone as well, although nothing was wrong with them. That was
[bug 14](../BUG_DIARY.md#b14---real-one-damaged-record-deleted-every-good-record-behind-it). The simulator and the model both
had a rule that a damaged record excuses the loss of all records after it. That rule had been written by looking at what the code does. Now
[one flipped bit never costs an event](../test/storage/damage.test.ts "one flipped bit, whichever it is, never costs an event without the operator's word")
unless somebody decides so: the exchange refuses such a log, changes nothing, and says what is still good.

A simulator tries many orders of events, but not all of them. For that there is [a TLA+ model](tla.md#what-the-model-says) of the log,
the snapshots and recovery (`npm run tla`). It is much smaller than the code, and within its bounds the
checker tries every order in which steps and faults can happen. A model that passes proves little if it
can't fail, so there is a version for every important step where that step is left out, and [each of them
must break one named promise](../test/tla.test.ts "every step that can be left out breaks an invariant of the model and has a test of the real code"). Without the renaming, the checker prints the story above, step by step.

What none of this covers is a disk that says "written" and has not written. That is one of the
[limitations](limitations.md).

## The closing auction

At the end of the day, orders are collected without trading, and then they all trade at one price. It is [the
price with the most volume](../test/auction/uncross.test.ts "U1. maximum executable volume wins"), and if several prices have the same volume there are [three more rules](../DECISIONS.md#d43---the-uncross-one-price-maximum-volume-fixed-tie-breaks) to pick
one. Ties are where two versions of an auction usually differ, so every rule has a small example, and [a
brute-force version](../src/reference/referenceAuction.ts) that counts every order at every price [has to agree on random orders](../test/auction/uncross.test.ts "the real uncross equals the brute-force reference (differential)").

The strongest of these tests needs no second version. It tries all prices in a wide range and checks that [none of
them could have traded more](../test/auction/uncross.test.ts "the matched volume is the maximum over ALL prices (every integer from 1 to 200)"). And after the auction [the book must not be crossed](../test/auction/auction.test.ts "replay of the log gives the same outputs and hash; after the close the book is not crossed; positions sum to zero"): if a buyer and a seller
are left who could still trade, the price was wrong.

The auction ends at a seeded event, and the seed is in the log, so a replay [closes at the same event](../test/auction/rules.test.ts "B1. a second RandomClose while in RandomClose is rejected; with seed 7 the close falls two events later").
That makes it repeatable, but not secret: whoever reads the log can work out the closing event in advance. A real exchange must not allow
that. The [limitations](limitations.md#matching-and-the-auction) say what would fix it.

## A button that stops the market

An operator can [halt the market](halt.md) in any phase. Nothing trades then, not even [an auction whose random close is due](../test/stories/halt.stories.test.ts "H6. a random close that is due waits for the end of the halt, and the first event after it comes too late for the auction"). The operator can also cancel
all orders of one trader or of everybody in one event, so that [a crash leaves all of them or none](../test/server/halt.test.ts "a crash while a mass cancel is written, after any number of bytes: all of the orders are gone or none, and asking again settles it"). A small market has only a few thousand
states, so [every command is tried in every one of them](../test/engine/haltWorld.test.ts "in a halted market nothing trades and nothing is taken or changed, whatever comes; and what is refused changes nothing").

All of that was right, and the button still did not work. When a program sent orders without a pause, which is exactly when an operator needs the button, the server refused the halt. Its own limits,
[the one for all traders](../BUG_DIARY.md#b47---real-one-program-that-sends-without-a-pause-kept-everybody-else-out-also-the-operator) and [the one for an address](../BUG_DIARY.md#b49---real-a-program-at-the-operators-own-address-kept-him-from-stopping-it), kept the operator out
together with the program. No test of the engine could have shown that.

## Somebody else's data

Everything so far was tested with data that the project's own code had made, so it contained only cases that were already known. LOBSTER has free samples
of real NASDAQ days: one file with every order, cancel and execution, and one with the best levels of the book after
each of them. [An adapter](../src/adapters/lobsterRebuild.ts) rebuilds the book from the first file and compares it with the second one after every
row.

It had passed [all tests with generated files](../test/adapters/lobster.prop.test.ts "a file with little depth that starts in the middle of a run matches on every row"). The first real file stopped it in the first hour of trading: a few
timestamps had [more digits than the format allows](../BUG_DIARY.md#b10---real-the-lobster-reader-refused-times-with-more-than-9-decimals). The project's own test files never did, because they came from the same
description of the format as the reader. With that fixed, the book is right after every row of the day.
[The guide](market-data.md) says how to run it with the free sample.

The file also says which order every trade filled, so one can ask whether this engine would have picked the same one.
It nearly always would. Where it would not, [the file does not show enough to say why](../DECISIONS.md#d56---the-first-real-lobster-file-what-it-changed-extends-d52-d53). The engine was not changed to
fit.

## What should come next

- **More real data.** One day of one stock is one file. The next one should have a trading halt, which this one does
  not have.
- **A disk that lies.** The simulated disk can lose data and flip bits, but it never claims a write that did
  not happen.
- **A longer run on three machines.** The market can run on [three machines](cluster.md) now. On separate ones it has run only
  [once, for minutes and in one region](cluster.md#on-three-separate-virtual-machines).
- **Another pair of eyes.** Nobody else has reviewed the replication or the security of the server.

## What this shows

Most of the bugs were not in the matching. They were in what had been taken for granted: that the lists were
long, that two books are two opinions, that a right hash means the right file, that a number is a number, that a file
looks like its description.

No single method found all of them. Mutation testing, a new invariant, the simulators, the second language, the first real file,
a click in a real browser and the first run on Windows each showed something that the others had missed. Many more came from asking what else
could go wrong, and trying it. [The diary](../BUG_DIARY.md) has each bug with a small example.
