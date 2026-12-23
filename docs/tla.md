# TLA+ model of the log, snapshots and recovery

[spec/Recovery.tla](../spec/Recovery.tla) describes the durable exchange as a small state machine, and
the model checker TLC tries every order in which its steps and the faults can happen, within bounds.
The simulator (`npm run sim`) runs the real code on random orders; the model checks all orders of a
simplified version. They find different things: a random run may never hit the one bad order, and the
model can't see a bug below its level of detail.

## Run it

```bash
npm run tla                               # the model must pass, and every broken variant must fail
npm run tla -- --skip set-stale-aside     # one broken variant: prints its counterexample, exit code 1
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
| `log`, `snaps` | the files as the running process sees them |
| `diskLog`, `diskSnaps`, `logName` | what is on the disk for sure: content after an fsync of the file, names after an fsync of the directory |
| `pc` | the next step of the process; `"down"` = not running |
| `state`, `pending` | `DurableExchange.state`, `FileLogWriter.sinceSync` |
| `next`, `acked`, `flushed`, `promise`, `damagedFrom`, `faults` | only for the invariants and the bounds; the exchange does not have them |

### Actions

| Action | Function | Step |
|---|---|---|
| `Append1` | `src/exchange/durableExchange.ts` > `submit`, `src/sequencer/sequencer.ts` > `sequence` | the next command gets a seq and is appended to the log |
| `ApplyAndAnswer` | `src/log/eventLog.ts` > `append`, `src/exchange/durableExchange.ts` > `submit` | fsync if the policy asks for it, apply, answer |
| `CarryOnAfterFailedFsync` | `src/exchange/durableExchange.ts` > `unlessStopped` | broken variant only: this function is what prevents it |
| `FlushAndWriteTemp` | `src/exchange/durableExchange.ts` > `snapshot`, `src/storage/snapshot.ts` > `writeSnapshot` | flush the log, write the temp file |
| `FsyncTemp` | `src/storage/snapshot.ts` > `writeSnapshot` | fsync the temp file |
| `RenameTemp` | `src/storage/snapshot.ts` > `writeSnapshot` | give it its real name |
| `FsyncDirectory` | `src/storage/snapshot.ts` > `writeSnapshot` | make the name durable |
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
| `PromiseKept` | with `per-event` every acknowledged event survives a power cut, with `batch:N` all but the last N-1, with `none` everything up to the last snapshot or restart; if only the process died, everything survives (D39, D49) |
| `NoSnapshotAhead` | after a power cut no snapshot is ahead of the log (D40) |
| `NoGarbageApplied` | a torn or damaged record is never applied (D38, D41) |
| `SnapshotsAreWhole` | a file under a real snapshot name is complete (D40) |

`PromiseKept` leaves out records from the first damaged one on: no single log file can protect those.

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
| `set-stale-aside` | `StateIsTheLog` | `test/storage/durability.test.ts` > "a snapshot beyond a cut log is set aside for good, so it can't come back when the log has grown past it" |
| `fsync-log-on-recovery` | `PromiseKept` | `test/storage/durability.test.ts` > "batch(3): events that a restart brought back are durable, so the next power cut loses at most 2" |
| `fsync-directory-on-recovery` | `PromiseKept` | `test/storage/durability.test.ts` > "the log's own name is durable even if the process that created it died before the directory fsync" |

The last four are the real bugs B3 to B6 of the bug diary. The simulator found them first; the model
finds each of them again from the missing step alone.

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

### Counterexample: a stale snapshot is left where it is (B4)

`npm run tla -- --skip set-stale-aside`. Again without the first start and without the steps of recovery
that change nothing.

```
   6  Append1             log = <<event 1>>
   7  ApplyAndAnswer      state = <<1>>
      ...                 a snapshot of <<1>> is written: snaps = {[at |-> 1, state |-> <<1>>]}
  11  Die
  12  Damage              record 1 is damaged
  13  CutLog              log = <<>>
      ...                 recovery skips the snapshot (it is beyond the log) but leaves it there
  17  LoadAndReplay       state = <<>>
  18  Append1             log = <<event 2>>
  19  Die                 (or a power cut that keeps the record)
      ...                 recovery: the log has one event, the snapshot is at 1, so it is used
  24  LoadAndReplay       state = <<1>>, log = <<event 2>>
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

- Bytes: a record is good or not. That the checksum notices every changed character is tested on the code.
- Records that a newer version has written: recovery refuses such a log and changes nothing (D59).
- The engine: applying an event only appends its number.
- Damaged snapshots: their hash is checked, and a snapshot that is skipped is the same as one that does not
  exist. That the hash covers everything is not visible here (B7 was such a bug).
- A disk that loses pages after a failed fsync but still shows them to readers (D49, known limit).
- That the code does what the model says. The table of actions is checked by hand; the test
  `test/tla.test.ts` only makes sure that no action, step or function in it is missing.
