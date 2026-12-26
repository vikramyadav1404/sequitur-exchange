# Four TLA+ models

Most of this page is about the first model, which covers the log, snapshots and recovery. The other three follow at the end:

- [continuous trading and the position limit](#the-second-model-continuous-trading-and-the-position-limit),
- [three machines](#the-third-model-three-machines),
- [an order that is changed while others trade with it](#the-fourth-model-an-order-that-is-changed-while-others-trade-with-it).

[spec/Recovery.tla](../spec/Recovery.tla) describes the durable exchange as a small state machine, and
the model checker TLC tries every order in which its steps and the faults can happen, within bounds.
The simulator (`npm run sim`) runs the real code on random orders; the model checks all orders of a
simplified version. They find different things: a random run may never hit the one bad order, and the
model can't see a bug below its level of detail.

## Run it

```bash
npm run tla                               # all models must pass, and every broken variant must fail
npm run tla -- --skip refuse-damage       # one broken variant: prints its counterexample, exit code 1
```

You need Java 11 or newer. The script downloads the pinned TLA+ tools once into `.tools/` (not committed)
and checks their SHA-256. On GitHub this is a workflow that is started by hand (`.github/workflows/tla.yml`); it does not
run on every push.

## What the model says

Events are the numbers 1, 2, 3, ... in the order they are submitted. The engine state is the list of
events that were applied, not only their count: after a cut log has grown again, "3 events" can mean two
different histories, and that is exactly what one of the bugs was about (BUG_DIARY B4).

| Variable | In the code |
|---|---|
| `policy` | `Durability` in `src/log/eventLog.ts`: 1 = `per-event`, N = `batch:N`, 0 = `none` |
| `log`, `snaps`, `kept` | the files as the running process sees them: the log, the snapshots, and the ends that were cut off the log |
| `diskLog`, `diskSnaps`, `diskKept`, `logName` | what is on the disk for sure: content after an fsync of the file, names after an fsync of the directory |
| `pc` | the next step of the process; `"down"` = not running, `"refused"` = it has ended because the log is damaged |
| `state`, `pending` | `DurableExchange.state`, `FileLogWriter.sinceSync` |
| `next`, `acked`, `flushed`, `promise`, `hit`, `gone`, `faults` | only for the invariants and the bounds; the exchange does not have them |

A mark (D69) is a snapshot without a state. It is written after the same flush, and all that matters about it is whether it is ahead of
the log. So for the model it is one of `snaps`, and has no steps of its own. The simulator runs the real code with marks
(`npm run sim -- --growing`).

A record in the log is good or not (does its checksum fit?), and whole or not (was it written to its end?). A crash can leave one
that is neither at the end of the log. Damage hits a record that was whole.

### Actions

| Action | Function | Step |
|---|---|---|
| `Append1` | `src/exchange/durableExchange.ts` > `submit`, `src/sequencer/sequencer.ts` > `sequence` | the next command gets a seq and is appended to the log |
| `ApplyAndAnswer` | `src/log/eventLog.ts` > `append`, `src/exchange/durableExchange.ts` > `submit` | fsync if the policy asks for it, apply, answer |
| `CarryOnAfterFailedFsync` | `src/exchange/durableExchange.ts` > `unlessStopped` | broken variant only: this function is what prevents it |
| `FlushAndWriteTemp` | `src/exchange/durableExchange.ts` > `snapshot`, `src/storage/snapshot.ts` > `writeSnapshot` | flush the log, write the temp file |
| `FsyncTemp` | `src/storage/fs.ts` > `writeWhole` | fsync the temp file |
| `RenameTemp` | `src/storage/fs.ts` > `writeWhole` | give it its real name |
| `FsyncDirectory` | `src/storage/fs.ts` > `writeWhole` | make the name durable |
| `Refuse` | `src/storage/recovery.ts` > `recover`, `src/storage/logEnd.ts` > `isUnfinishedWrite` | the log is damaged: say so and end, and change nothing |
| `KeepEnd` | `src/storage/recovery.ts` > `keepEnd` | copy the end of the log to a file of its own; after `Refuse`, this is the operator who accepts the loss |
| `FsyncKeptEnd` | `src/storage/fs.ts` > `writeWhole` | make the name of that file durable |
| `StopBeforeCut` | `src/storage/recovery.ts` > `recover` | the log is not the one any more that was read: stop, and change nothing |
| `CutLog` | `src/log/eventLog.ts` > `scanLog`, `src/storage/recovery.ts` > `recover` | keep the longest good prefix of the log |
| `FsyncLogAgain` | `src/storage/recovery.ts` > `recover` | fsync the log |
| `SetStaleAside` | `src/storage/recovery.ts` > `recover` | rename snapshots beyond the log to `.stale` |
| `FsyncDirectoryAgain` | `src/storage/recovery.ts` > `recover` | fsync the directory |
| `LoadAndReplay` | `src/storage/recovery.ts` > `recover` | newest usable snapshot, then the records after it |
| `Die` | `src/sim/simulator.ts` > `kill` | the process dies; the operating system keeps what it wrote |
| `PowerCut` | `src/storage/fs.ts` > `crash` | only what is on the disk for sure survives, plus any part of the rest |
| `Damage` | `src/storage/fs.ts` > `corrupt` | a bit flips in one log record |

A failed fsync is not an action of its own: the exchange stops, which is the same as `Die` just before that
fsync. `Die` and `PowerCut` can happen at every step, even in the middle of a snapshot or of recovery.

The disk of the model is less kind than the one of the simulator. A changed name that was not fsynced
may or may not survive a power cut, and a log that was cut but not fsynced can come back at its old length.

### Invariants

| Invariant | Meaning |
|---|---|
| `StateIsTheLog` | while the exchange is ready, its state is exactly the events of the log, so after recovery it is the state after some prefix of what was logged (D41) |
| `PromiseKept` | with `per-event` every acknowledged event survives a power cut, with `batch:N` all but the last N-1, with `none` everything up to the last snapshot or restart; if only the process died, everything survives (D39, D49). A damaged record costs only itself, until the operator accepts the loss (D63) |
| `RefusesOnlyDamage` | a crash alone, wherever it comes, never makes a start refuse the log (D63) |
| `CutIsKept` | what is cut off the log is in another file, and no power cut can take it away (D63) |
| `NoSnapshotAhead` | after a power cut no snapshot is ahead of the log (D40) |
| `NoGarbageApplied` | a torn or damaged record is never applied (D38, D41) |
| `SnapshotsAreWhole` | a file under a real snapshot name is complete (D40) |

`PromiseKept` used to leave out all records from the first damaged one on. That was what the code did, and not what a trader
wants, so the model accepted a recovery that deleted good records (BUG_DIARY B14).

## Can the model fail?

Every row leaves one step out of the model (the constant `Skip`). TLC then has to find a counterexample
for the named invariant; `npm run tla` fails if it does not. It also fails if there is an action that
TLC never took. The last column is the test that checks the same step in the real code.

| Step left out | Breaks | Test of the real code |
|---|---|---|
| `fsync-temp-file` | `SnapshotsAreWhole` | `test/storage/durability.test.ts` > "the temp file is fsynced before the rename, so a crash right after a snapshot keeps it whole" |
| `flush-before-snapshot` | `NoSnapshotAhead` | `test/storage/durability.test.ts` > "a crash loses at most what the durability policy allows" |
| `check-records` | `NoGarbageApplied` | `test/storage/durability.test.ts` > "any changed character is caught by the checksum or the parser" |
| `stop-after-failed-fsync` | `PromiseKept` | `test/storage/durability.test.ts` > "after a failed fsync the exchange refuses everything until it is reopened" |
| `refuse-damage` | `PromiseKept` | `test/storage/damage.test.ts` > "one flipped bit, whichever it is, never costs an event without the operator's word" |
| `tell-torn-from-damaged` | `RefusesOnlyDamage` | `test/storage/logEnd.test.ts` > "can end at any character of a record; the longest record is known" |
| `keep-end` | `CutIsKept` | `test/storage/damage.test.ts` > "no byte is ever gone, and the next recovery comes to the same end" |
| `fsync-kept-end` | `CutIsKept` | `test/sim/simulator.test.ts` > "an end that is cut off and not kept, or kept under a name that a power cut takes away" |
| `look-again` | `CutIsKept` | `test/storage/damage.test.ts` > "a log that changes while recovery reads it is not cut" |
| `set-stale-aside` | `StateIsTheLog` | `test/storage/durability.test.ts` > "a snapshot beyond a cut log is set aside for good, so it can't come back when the log has grown past it" |
| `fsync-log-on-recovery` | `PromiseKept` | `test/storage/durability.test.ts` > "batch(3): events that a restart brought back are durable, so the next power cut loses at most 2" |
| `fsync-directory-on-recovery` | `PromiseKept` | `test/storage/durability.test.ts` > "the log's own name is durable even if the process that created it died before the directory fsync" |

Six of them are real bugs of the bug diary: `stop-after-failed-fsync` and the last three are B3 to B6, `refuse-damage` is B14, and
`fsync-kept-end` is B20. The model finds each of them again from the missing step alone. Without `look-again` TLC tells a
story that nobody had thought of: a record is damaged just between the copy and the cut. The code has the step for another
reason, a second program that writes to the log.

### Counterexample: a snapshot is written before the log is flushed

`npm run tla -- --skip flush-before-snapshot`, policy `none`. The five steps of the first start are left
out here.

```
   6  Append1             log = <<event 1>>
   7  ApplyAndAnswer      state = <<1>>, acked = <<1>>
   8  FlushAndWriteTemp   (the flush is left out: diskLog stays empty)
   9  FsyncTemp
  10  RenameTemp          snaps = {[at |-> 1, state |-> <<1>>]}
  11  PowerCut            log = <<>>, snaps = {[at |-> 1, state |-> <<1>>]}
```

The snapshot survived and the event that it contains did not: `NoSnapshotAhead` is false.

### Counterexample: a damaged log is cut instead of refused (B14)

`npm run tla -- --skip refuse-damage`, policy `per-event`, again without the first start.

```
   6  Append1             log = <<event 1>>
   7  ApplyAndAnswer      acked = <<1>>
   8  Append1             log = <<event 1, event 2>>
   9  ApplyAndAnswer      acked = <<1, 2>>
  10  Die
  11  Damage              record 1 is damaged
  12  KeepEnd             both records are copied to another file
  13  FsyncKeptEnd
  14  CutLog              log = <<>>
```

Event 2 was confirmed, its record is undamaged, and it is not in the log any more: `PromiseKept` is false.

### Counterexample: a stale snapshot is left where it is (B4)

`npm run tla -- --skip set-stale-aside`. Again without the first start and without the steps of recovery
that change nothing.

```
   6  Append1             log = <<event 1>>
   7  ApplyAndAnswer      state = <<1>>
      ...                 a snapshot of <<1>> is written: snaps = {[at |-> 1, state |-> <<1>>]}
  11  Die
  12  Damage              record 1 is damaged
  13  Refuse
  14  KeepEnd             the operator accepts the loss: record 1 is copied to another file
      ...
  16  CutLog              log = <<>>
      ...                 recovery skips the snapshot (it is beyond the log) but leaves it there
  20  LoadAndReplay       state = <<>>
  21  Append1             log = <<event 2>>
  22  Die                 (or a power cut that keeps the record)
      ...                 recovery: the log has one event, the snapshot is at 1, so it is used
  27  LoadAndReplay       state = <<1>>, log = <<event 2>>
```

The log says that event 2 happened and the state says event 1: `StateIsTheLog` is false. TLC also shows when
the step does not matter: with no damaged records allowed (`MaxDamage = 0`) and every other step in place,
leaving it out breaks nothing.

## Bounds, and why they are enough

`spec/Recovery.cfg`: 4 events, the policies `none`, `per-event`, `batch:2` and `batch:3`, 2 power cuts,
2 process deaths, 1 damaged record.

- Every bug that is known, and every step that can be left out, shows up with 2 events and at most 3 faults.
  The bounds allow twice the events and 5 faults.
- After every recovery the exchange is in the same kind of state as before: a log, some snapshots, nothing
  pending. A longer run repeats these situations with longer lists. Two rounds of "fault, recovery, more
  events, fault" fit into the bounds, and that is what the bugs around a restart need.
- `batch:3` with 4 events covers a batch that is full, one that is partly full, and a restart in between.

This is an argument, not a proof: TLC says nothing about 5 events or 3 power cuts. To try larger bounds,
change the numbers in the `.cfg` file.

## What the model leaves out

- Bytes: a record is good or not, and whole or not. That the checksum notices every changed character, and how the code sees that a
  record is not whole, is tested on the code.
- A second program with the same market: the lock (D64) is tested with real processes.
- Files that somebody exchanges by hand. The checksum of the log in a snapshot is there for that (D63). The model is right without
  it, as long as nobody touches the files.
- Records that a newer version has written: recovery refuses such a log and changes nothing (D59).
- The engine: applying an event only appends its number. The second model is about it.
- Another version of the program that gives other answers for the same log (D70), and the second reading of the log that finds it.
- Whether a start ever finishes. The model says what must never happen, not what has to happen in the end.
- Damaged snapshots: their hash is checked, and a snapshot that is skipped is the same as one that does not
  exist. That the hash covers everything is not visible here (B7 was such a bug).
- A disk that loses pages after a failed fsync but still shows them to readers (D49, known limit).
- Whether the code does what the model says. The table of actions was checked by hand; the test
  `test/tla.test.ts` only makes sure that no action, step or function in it is missing.

## The second model: continuous trading and the position limit

[spec/Matching.tla](../spec/Matching.tla) is one book in the continuous phase: limit and IOC orders, amend, cancel, the four ways to
prevent a trade with oneself, and a position limit that can be lowered at any time (D6, D7, D29, D30, D32, D70). A step is one command
that is accepted. TLC tries every sequence of them within the bounds of `spec/Matching.cfg`: 2 traders, 2 prices, orders for 1 or 3 lots,
2 position limits, 4 orders, and as many amends, cancels and changed limits as there can be.

| Action | Function | Step |
|---|---|---|
| `SomeNewOrder` | `src/risk/riskGate.ts` > `checkOrder`, `src/book/orderBook.ts` > `sweep` | the limit allows it; it trades with the best orders first, and the rest goes into the book or is cancelled |
| `SomeCancel` | `src/book/orderBook.ts` > `cancel` | the order leaves the book |
| `SomeAmend` | `src/risk/riskGate.ts` > `requestOf`, `src/book/orderBook.ts` > `amend` | it keeps its place, or it leaves and arrives again |
| `SomeLimit` | `src/engine/engine.ts` > `stepInPlace` | another position limit for everybody |

| Must always hold | Meaning |
|---|---|
| `NotCrossed` | no buyer in the book would pay what a seller in it asks |
| `NobodyIsPassedOver` | when an order trades, everybody with a better price, or who came earlier at the same price, has left the book |
| `TradesAreAtTheMakersPrice` | a trade is at the price of the order that was there first |
| `PlacesAreKeptOrLost` | an amend at the same price keeps the place in the queue if and only if it does not ask for more lots |
| `NobodyTradesWithHimself` | in none of the four modes |
| `PositionsCancelOut` | all positions together are 0 |
| `LimitHolds` | no accepted command brings a trader beyond the limit, even if all of their open orders trade; and a trader who is beyond it, because it was lowered, never gets further away |
| `WayBackIsOpen` | a trader who is beyond the limit and has no open orders on the way back can always send one for a single lot |

| Rule left out | Breaks | Test of the real code |
|---|---|---|
| `best-price-first` | `NobodyIsPassedOver` | `test/book/scenarios.test.ts` > "10. a better price beats an earlier order" |
| `first-come-first-served` | `NobodyIsPassedOver` | `test/book/scenarios.test.ts` > "8. FIFO at the same price: earlier order fills first" |
| `price-of-the-maker` | `TradesAreAtTheMakersPrice` | `test/stories/book.stories.test.ts` > "S20. a deep cross trades at each maker's price (price improvement for the taker)" |
| `no-trade-with-oneself` | `NobodyTradesWithHimself` | `test/stories/amendStp.stories.test.ts` > "T1. CancelResting (default): the own resting order is cancelled and the taker keeps walking" |
| `both-sides-of-a-trade` | `PositionsCancelOut` | `test/model/outside.test.ts` > "no lot is lost, nobody is passed over or gets beyond a limit, and every refusal is right: %s" |
| `more-lots-lose-the-place` | `PlacesAreKeptOrLost` | `test/stories/amendStp.stories.test.ts` > "A2. qty increase loses priority: the order moves to the tail of its level" |
| `amended-orders-trade` | `NotCrossed` | `test/stories/amendStp.stories.test.ts` > "A4. an amend that crosses trades first as a taker, then rests the rest at the new price" |
| `count-open-orders` | `LimitHolds` | `test/risk/risk.test.ts` > "R3. position limit counts open orders as if they filled" |
| `only-its-own-side` | `WayBackIsOpen` | `test/risk/riskGate.test.ts` > "R9. whoever is beyond a limit that was lowered can come back in steps of any size, and get no further away" |

`only-its-own-side` is B26: both engines had it that way. TLC finds it in three steps: a trade brings one trader to +3 and the other to -3,
and then the limit is lowered to 1. Now an order for one lot on the way back is refused.

### The same steps as the code

For this model, a program and not only a person checks that the code does what the model says. `test/engine/smallWorld.test.ts` tries every sequence of
commands in the real engine, with the same bounds but 3 orders, and writes down every step from one state to another. A state is the book,
the positions, the limit, the number of orders and the trades of the last command. TLC writes down the steps of the model. Both lists
have to be the same, and `spec/Matching.states.json` holds their length and their SHA-256. `npm test` compares the engine with that
file, `npm run tla` the model. So within these bounds nothing can happen in the code that can't happen in the model, or the other way round.

### What it leaves out

Amends by the whole quantity: `test/engine/smallWorld.test.ts` shows that in every one of these states each of them is an amend by what is left, or a cancel, and both are here.
FOK and post-only orders, the collar, the largest order size, limits for single traders, orders without a participant, refused commands (they change nothing), trading phases
and the closing auction, and all large numbers. These are tested: see "Checks that do not depend on the engine" in [SPEC.md](../SPEC.md). The bounds are small,
so a mistake that needs a fifth order or a third price is not found. This checks all cases within the bounds. It is not a proof for all markets.

## The third model: three machines

[spec/Cluster.tla](../spec/Cluster.tla) is the protocol by which three machines keep one history (D83, D84; [cluster.md](cluster.md)). Messages are a
set, and one that has arrived can stay in it. So a message can come late, twice, in another order or never, and that includes every way to
cut the network. A step of the model is one message, one decision of the operator, or one accident.

| Action | Function | Step |
|---|---|---|
| `Propose` | `src/cluster/member.ts` > `propose`, `src/cluster/leaderDesk.ts` > `submit` | an order comes to a leader, for the first time or again; it goes into its journal |
| `Answer` | `src/cluster/member.ts` > `entries`, `src/cluster/member.ts` > `commitWhatTwoHave` | the leader notes what the other one has, commits, and sends what comes next |
| `Ask` | `src/cluster/member.ts` > `ask` | a follower asks for what comes behind a place in its journal |
| `Take` | `src/cluster/member.ts` > `takeEntries` | it drops what differs, writes down what is new, and commits |
| `Stand` | `src/cluster/member.ts` > `standNow` | the operator wants this machine to lead |
| `Vote` | `src/cluster/member.ts` > `vote` | another machine votes, or not |
| `Lead` | `src/cluster/member.ts` > `takeVote` | with one other vote it leads, and writes the first entry of its term |
| `Restart` | `src/cluster/member.ts` > `open` | only what is on the disk is left |
| `Replace` | `src/cluster/member.ts` > `open` | the machine has burned, and an empty one takes its place |
| `Hear` | `src/cluster/member.ts` > `takeWho` | the empty machine hears from another one which term that knows |
| `PutBack` | `src/cluster/member.ts` > `open` | somebody puts an old copy in the place of a disk, and the machine starts with it |
| `BeSure` | `src/cluster/member.ts` > `remember` | a machine that has started again hears from another one which term that knows and how far its journal goes |
| `Lose` | `src/cluster/runner.ts` > `ask` | a message gets lost |

| Must always hold | Meaning |
|---|---|
| `OneLeader` | no term has two leaders |
| `OneHistory` | no two histories become committed, and what a machine knows to be committed is just that |
| `CommittedStays` | what was committed is in the journal of every later leader, at the same place |
| `OnTwoDisks` | what is committed is on two disks, unless a machine has just burned or has got an old disk |
| `OrderOnce` | no order is committed twice, however often it was sent |
| `CommitForward` | as long as a machine runs, what it knows to be committed never becomes less |

| Rule left out | Breaks | Test of the real code |
|---|---|---|
| `disk` | `OnTwoDisks` | `test/cluster/journal.test.ts` > "has the same entries after a power cut, and knows their terms and events" |
| `two` | `OnTwoDisks` | `test/cluster/member.test.ts` > "is confirmed when it is on two disks, and nobody sees it before that" |
| `own` | `CommittedStays` | `test/cluster/member.test.ts` > "can't use what somebody had before: entries of an older term are committed only with one of its own" |
| `one-vote` | `OneLeader` | `test/cluster/member.test.ts` > "is given once in a term, is on the disk before it is given, and goes only to somebody with as much" |
| `this-term` | `OneLeader` | `test/cluster/member.test.ts` > "that comes late is for its own term only, and the first question changes nothing" |
| `newest` | `OneHistory` | `test/cluster/member.test.ts` > "is given once in a term, is on the disk before it is given, and goes only to somebody with as much" |
| `fence` | `CommittedStays` | `test/cluster/member.test.ts` > "confirms nothing any more, stops when it hears of the new term, and is a follower after every start" |
| `late` | `CommittedStays` | `test/cluster/member.test.ts` > "count only for the question that was asked last, also after a restart (B38)" |
| `forward` | `CommitForward` | `test/cluster/simulator.test.ts` > "keep all promises, whatever goes wrong, and in the end everything goes on (fixed seeds)" |
| `number` | `OrderOnce` | `test/cluster/member.test.ts` > "counts once, however often it comes: while it is on its way, after it was confirmed, and to the next leader" |
| `empty` | `CommittedStays` | `test/cluster/member.test.ts` > "does not vote or count before it has everything, and first hears from both others which terms there are" |
| `whole` | `CommittedStays` | `test/cluster/member.test.ts` > "gets the events from the log if the journal does not go back that far, also after a crash in the middle (snapshots of its own, D86)" |
| `both` | `CommittedStays` | `test/cluster/member.test.ts` > "does not vote or count before it has everything, and first hears from both others which terms there are" |
| `old` | `OneLeader` | `test/cluster/oldDisk.test.ts` > "does not count before both others have answered: nobody leads with its vote who does not have what it had confirmed" |
| `again` | `OneLeader` | `test/cluster/oldDisk.test.ts` > "does not vote a second time in a term in which it has voted before" |
| `floor` | `CommittedStays` | `test/cluster/oldDisk.test.ts` > "does not count before both others have answered: nobody leads with its vote who does not have what it had confirmed" |
| `start` | `CommittedStays` | `test/cluster/oldDisk.test.ts` > "counts by itself as soon as both others have answered, with everything that is on its disk; what it had said before the start has to be said again" |

Until D90 the rule `disk` broke `CommittedStays`. A machine that has started again asks the others now, so what one of them has not written down is no longer enough to lose a confirmed order. It is on one
disk only, and the next accident takes it.

The bounds are in `spec/Cluster.cfg`, and `spec/Cluster.bounds.json` has the other ones that are checked as well: two terms, one order, one message on its way at
a time, and one restart, one burnt machine or one old disk (a copy from the beginning; `npm run cluster:sim -- --all` tries copies of any moment, with the real code). One search begins later, in the situation of figure 8 of the Raft paper, because the way there is long.

What it leaves out: what is in an order and what the engine does with it; time, so it does not say that anything is ever finished; how a follower finds the
place from which it has to ask (the model lets it ask from everywhere); that old entries leave the journal and a machine gets them from the log; the claims of names;
damaged disks; two machines that burn at once; the word of the operator (`trust`, D90); and keys. `npm run cluster:sim` has most of that, with the real code: along single paths, and with `--all` in every
order within small bounds. **None of this is a proof.** What needs a third order, a fifth term or two slow messages at once is not looked at here.

## The fourth model: an order that is changed while others trade with it

In the second model a command counts in the moment in which it is sent. A real one needs time to arrive, and the order goes on trading meanwhile. [spec/Amend.tla](../spec/Amend.tla) has one
order, the requests of its sender, and the way between them and the market (D87). A request can arrive at any time, after a later one, or twice.

| Action | Function | Step |
|---|---|---|
| `SomeRequest` | `web/src/exchange/amend.ts` > `amendCommand` | the trader asks for another quantity of the whole order, or for its end, without knowing what has filled |
| `SomeArrival` | `src/risk/riskGate.ts` > `checkOrder`, `src/book/orderBook.ts` > `amend`, `src/book/orderBook.ts` > `endByAmend`, `src/book/orderBook.ts` > `cancel` | what is left is the whole minus what is filled by now; if that is nothing, the order ends |
| `SomeTrade` | `src/book/lifecycle.ts` > `fill` | others trade with it |
| `SomeSelfMatch` | `src/book/orderBook.ts` > `selfMatch` | self-match prevention takes lots off it, so the order itself gets smaller (D30) |

| Must always hold | Meaning |
|---|---|
| `NeverMoreThanAskedFor` | whatever crosses on the way, nobody trades more than the largest quantity they ever asked for |
| `AnAmendIsKept` | once an amend has arrived, the order gets no further than it says, or stays where it is if it is further already |
| `WholeIsFilledAndLeft` | the whole order is what it has filled and what is left of it, as long as it is open |
| `NoLargerThanAllowed` | no order gets beyond the largest quantity in steps |
| `FinishedStaysFinished` | an order that is filled or cancelled is never open again |

| Rule left out | Breaks | Test of the real code |
|---|---|---|
| `the-whole-order` | `NeverMoreThanAskedFor` | `test/stories/amendWhole.stories.test.ts` > "W1. the fill comes first: of 8 lots in all, 5 are filled, so 3 are left" |
| `end-if-it-has-enough` | `AnAmendIsKept` | `test/stories/amendWhole.stories.test.ts` > "W6. fewer lots than are filled already: a trade can't be taken back, but the rest is cancelled" |
| `finished-is-final` | `FinishedStaysFinished` | `test/stories/amendWhole.stories.test.ts` > "W8. an order that is filled stays finished, also if the amend asks for more" |
| `limit-for-the-whole` | `NoLargerThanAllowed` | `test/stories/amendWhole.stories.test.ts` > "E1. the largest quantity of an order is about the whole order, so nobody gets beyond it in steps" |
| `keep-the-count` | `WholeIsFilledAndLeft` | `test/stories/amendWhole.stories.test.ts` > "W3. several fills, before the amend and after it, and then another amend" |
| `a-smaller-order` | `WholeIsFilledAndLeft` | `test/stories/amendWhole.stories.test.ts` > "W13. lots that DecrementAndCancel takes away make the order itself smaller; they are not filled" |

`the-whole-order` is B46: until then an amend said what should be left. `npm run tla -- --skip the-whole-order`, for an order of 2:

```
   1  Request             an amend to 2 is on its way
   2  SomeTrade           filled = 1, left = 1
   3  SomeArrival         left = 2
   4  SomeTrade           filled = 3, and 2 is the most that was ever asked for
```

As with the second model, the engine is compared with this one step by step. `test/engine/amendWorld.test.ts` does everything that can happen here with the real engine, every amend also with a new price, so
that the order leaves its place in the book and comes back. `spec/Amend.states.json` holds how many steps there are and their SHA-256. `npm test` compares the engine with it, `npm run tla` the model.

The bounds (`spec/Amend.cfg`): quantities from 1 to 5, no order above 4, and 3 requests. Every rule that is left out shows with 2 requests and an order of 2.

What it leaves out: prices and the other orders in the book (the second model), the position limit and the phases, and that the page asks again until it has an answer (D60). A request with a ref counts once
(D59). Here one can count twice, and nothing above relies on it counting only once.
