# TLA+ model of the log, snapshots and recovery

[spec/Recovery.tla](../spec/Recovery.tla) describes the durable exchange as a small state machine, and
the model checker TLC tries every order in which its steps and the faults can happen, within bounds.
The simulator (`npm run sim`) runs the real code on random orders; the model checks all orders of a
simplified version. They find different things: a random run may never hit the one bad order, and the
model can't see a bug below its level of detail.

## Run it

```bash
npm run tla                               # the model must pass, and every broken variant must fail
npm run tla -- --skip refuse-damage       # one broken variant: prints its counterexample, exit code 1
```

Needs Java 11 or newer. The script downloads the pinned TLA+ tools once into `.tools/` (not committed)
and checks their SHA-256. In CI it is a manual workflow (`.github/workflows/tla.yml`).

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

A mark (D69) is a snapshot without a state: it is written after the same flush, and only the question if it is ahead of the log is
asked about it. So for the model it is one of `snaps`, and has no steps of its own. The simulator runs the real code with marks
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
fsync. `Die` and `PowerCut` can happen at every step, also in the middle of a snapshot or of recovery.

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
wants, so the model was content with a recovery that deleted good records (BUG_DIARY B14).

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
- The engine: applying an event only appends its number.
- Damaged snapshots: their hash is checked, and a snapshot that is skipped is the same as one that does not
  exist. That the hash covers everything is not visible here (B7 was such a bug).
- A disk that loses pages after a failed fsync but still shows them to readers (D49, known limit).
- That the code does what the model says. The table of actions is checked by hand; the test
  `test/tla.test.ts` only makes sure that no action, step or function in it is missing.
