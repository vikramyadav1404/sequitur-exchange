# Storage: the files of a market, and what they rely on

This guide is for whoever runs a market: which files there are, what to do if a market does not open, and what the code takes for granted about
the operating system and the disk. [crash-recovery.md](crash-recovery.md) explains how recovery works, and D37 to D41, D49, D63, D64 and D97 of
[DECISIONS.md](../DECISIONS.md) explain why it works that way.

## The files in a market directory

| File | What it is | May it be deleted? |
|---|---|---|
| `log.ndjson` | the event log, the truth about the market | never |
| `snap-<seq>.json` | the state after event `<seq>`, for a faster start. A large one is written in lines (D69) | yes, while nothing has the market open. The next start then replays more |
| `log.chain` | the SHA-256 of the log after some of its events. It shows whether somebody has changed the log ([below](#has-somebody-changed-the-log)) | better not: without it, nobody can tell whether the log is still as it was written |
| `log.mark-<seq>` | empty. Its name says that the log had at least `<seq>` events | better not: it shows whether the end of the log is gone |
| `*.tmp`, `names.key.part` | a file that was not finished when the process ended | yes, while nothing has the market open |
| `log.cut-<seq>` | what recovery cut off the log. `<seq>` is the number of the first record in it | when nobody needs it any more |
| `snap-<seq>.json.stale`, `log.mark-<seq>.stale`, `log.chain.stale` | a snapshot, a mark or a chain that was ahead of the log when a loss was accepted | when nobody needs it any more |
| `market.lock` | the lock of the program that has the market open. It is always empty | no: see [One program per market](#one-program-per-market) |
| `names.key` | a secret: the key for the traders' names. Behind it there is one line for everybody who has sent a command (D75). It says which pseudonym is whose (D91), and also holds the trader's password record (D95) and their cancel-on-disconnect setting (D94) | no: all traders would lose their names, and nobody could tell any more whose orders are whose |
| `member.json`, `journal.ndjson` | only on a machine of a cluster: what it has promised to the others ([cluster.md](cluster.md)) | never while it is in the cluster. Without both, the directory is an ordinary market again |
| `operator.link` | a secret: the link for the operator, if others can reach the server ([security.md](security.md)) | yes. The next start makes a new one |

A second file of the same kind gets a number at the end of its name, for example `log.cut-000000000010.2`. Nothing is ever overwritten.

## What recovery finds, and what it does

| Behind the last good record of the log | Can a crash leave it? | What happens |
|---|---|---|
| nothing | yes | the market opens |
| one record without its end | yes | it is copied to `log.cut-<seq>` and cut off. The market opens and says so |
| one record with a whole sector that reads as zeros | yes | the same |
| a whole line that can't be read, even if it is the last one | no | refused |
| several lines, good or not | no | refused |
| a good record with the wrong number, because one is missing or there twice | no | refused |
| a record of a newer version, with the right checksum | - | refused (D59). Accepting a loss does not help |

Whatever the log looks like, two more rules apply:

- If a snapshot, a mark or a line of `log.chain` is ahead of the log, the market is refused. The same holds if there is one of these and the log
  itself is gone.
- If the log is complete but is not the one that `log.chain` describes, the market is refused too, and nobody can accept that as a loss.

A snapshot that can't be used, but is not ahead of the log, is reported and left where it is. An older one, or the whole log, is used instead.

## If a market is refused

Nothing has been changed, so there is no hurry.

1. Copy the whole directory to another place first.
2. Read the message. It says where the damage is, how many good records are behind it, and which snapshot is still good.
3. **Is there a good copy of the log**, for example a backup? Put it in the place of `log.ndjson`. It may be older than the damaged one. In that
   case the later events are missing, and the market is refused again for as long as there is a snapshot or a mark of them, so go on with step 4.
   A snapshot from another history does no harm: it names the log it belongs to, and is not used. A snapshot written by an older version does not
   name its log, so the start first makes sure that the log gives the same state.
4. **If there is none**, `npm run recover -- <dir> --accept-loss` continues after the last good record before the damage. All later events no
   longer count, not even the undamaged ones, and the next event gets the number of the first one that was lost. So this is a decision about
   confirmed orders, and not a repair.

The old log can always be put together again. If the damage was at record 10:

```bash
head -n 9 log.ndjson > old.ndjson && cat log.cut-000000000010 >> old.ndjson
```

`npm run replay -- <file>` reads a log, even that of a running market, and never changes anything.

## Has somebody changed the log?

The checksum in every record finds a mistake of the disk. Somebody who changes a record on purpose simply writes a new checksum, and `log.chain`
is there to catch that (D97). While the market runs, the server adds a line to it after every hundredth event, and within a second after the
last event if there are fewer:

```json
{"seq":100,"bytes":21034,"head":"9f31...","crc":"9a3c01ff"}
```

`head` is the SHA-256 of the log from its first byte to the end of this event. It depends on every byte before it. So if an event is changed,
removed, inserted or moved, this head and every later one come out different. You can compute it without this program:

```bash
head -n 100 data/market/log.ndjson | sha256sum
```

Every start compares the log with these lines before it does anything else. This command does the same, even while the market runs:

```bash
npm run chain -- data/market
```

| What somebody did to the log, with all checksums right again | What happens |
|---|---|
| changed an event, removed one, inserted one, or swapped two | refused. The message says between which two events it is |
| cut off the end | refused. The log had at least so many events |
| added events at the end | refused if the market was stopped with Ctrl+C or SIGTERM, because the last line then says that it was closed |
| any of these to the events after the last line, when the server had been killed | **not noticed.** These are the events of one second at most, and fewer than a hundred |
| took `log.chain` away as well | **not refused**, but the next start says that the log had no chain. After the first start of this version, and without an accepted loss, that must never happen |
| made a new `log.chain` for the changed log | **not noticed**, unless you compare with a head that was kept somewhere else |

On Windows only Ctrl+C is such a stop. Windows has no SIGTERM: if another program ends the server, for example the Task Manager, the server can't
do anything any more, just as after a kill. No confirmed order is lost by that, but the log is not closed.

There is no secret in this file, so it can't stop somebody who may write into the folder and knows what they are doing. What helps is a head that
this person can't reach. The server prints one when it starts and when it stops. Keep that line somewhere else, on paper, in an email to
yourself or in the log of the host, and check it later:

```bash
npm run chain -- data/market --expect 5700:9f31...
```

The line stays good forever: when the log has grown, it still says whether the first 5700 events are the same. With three machines there are three
logs with the same bytes, so the other two are such a place: `--expect` with the line of one machine has to match on the others too.

**If a market is refused because of this**, put a good copy of the log back. If you know who changed it and want to go on with the log as it is,
move `log.chain` to another place. The next start begins a new one.

**A copy of the folder** is best made while the server is stopped. If it has to be made while the market runs, copy `log.chain` first and the log
after it. The other way round the chain can be ahead of the log, and the copy then looks as if its end were gone.

A log from before D97 gets its first line at the first start of this version. No byte of the log changes. That line records what the log was like at
that moment, not whether it was right.

### If this version gives other answers

Versions before D70 refused some orders that the position limit allows, and versions before D74 rounded positions above 2^53 lots. If that
happened in a market that such a version ran, the message says so and names the event. Nothing is damaged. Either keep using the older version, or
move the snapshots away and start again. The log is then replayed with the right rule, and these orders count as accepted, although their
senders were told otherwise.

To find this out, the first start after the update replays the whole log if a position limit was set after the first event, or if all orders
together were for more than 2^53 lots. That can take minutes in a market with a long log and many resting orders. It then writes a new snapshot, and
later starts are as fast as before.

### Going back to an older version

An older version opens a market of a newer one as long as the log contains nothing that it does not know. These events are such things: the amend by
the whole quantity (D87), a halt and the cancel of all orders (D88), and a disabled trader (D92). The first one stops the older version: it says
that a newer version wrote the event, and changes no file.

So make a copy of the folder before an update if you may want to go back. The copy is only as good as the moment it was made: the orders that came
later are not in it.

An older version does not know `log.chain` either. If it runs the market for a while and you come back to this version, the start is refused, because
the log is longer than when it was closed. Move `log.chain` away in that case.

## One program per market

`serve`, `recover` and `simulate --dir` take the lock on `market.lock` before they read anything else, and keep it until they end. No other
program writes to a market, and the ones that write a new file (`--out`, `--checkpoints-out`) refuse to replace an existing `log.ndjson`.

If another program holds the lock, they say so and stop with exit code 2. Deleting the file does not help against that message. It only makes it
possible to open the market twice. If that happens, the first program that writes wins, and the other one stops at its next command, before it
writes. After a crash there is nothing to clean up.

## What is taken for granted

This was tried on Linux, with ext4 only: with real processes, `kill -9`, links, mounts, namespaces like those of a second container, a full disk,
and system calls that were made to fail. No computer with a disk of its own has lost its power in a test. One virtual machine was switched off
without a shutdown, once ([cluster.md](cluster.md#on-three-separate-virtual-machines)).

On Windows the test suite passes, including the tests of the lock with real processes. Nothing else was tried there: no full disk and no power cut.
macOS was not tried at all. What this table says about those two systems comes from their documentation, and "?" means that nobody has looked it up.

| Assumption | Who needs it | Linux | macOS | Windows | If it is wrong |
|---|---|---|---|---|---|
| What `fsync` has confirmed survives a power cut | everything | yes, if the disk does not lie about its cache | Node asks for `F_FULLFSYNC`, and for less if the disk can't do that | `FlushFileBuffers` | confirmed events can be lost. The start notices a gap, and also a missing end if a snapshot, a mark or a line of `log.chain` tells of it |
| `fsync` of a directory makes the names in it durable | the log's name, snapshots, `log.cut-*` | yes | ? | there is no such call, so `fsyncDir` does nothing (D49) | after a power cut a new file can be missing, even a new log |
| `rename` replaces a file as a whole | snapshots, `log.cut-*` | yes | ? | not promised | half a file under a real name. A snapshot shows it by its hash |
| A sector of 512 bytes is written as a whole or not at all | telling an unfinished write from damage | usual | usual | usual | a start is refused although nothing was lost |
| Bytes that were not written read as zeros | the same | yes | ? | ? | the same |
| With `group`, `batch:N` and `none`, later records do not reach the disk before earlier ones | the same | usual | ? | ? | a start is refused although nothing was lost that was promised |
| A lock ends with its process | the market lock | yes (fcntl) | yes (fcntl) | yes (LockFileEx), but it can take a moment, so a start waits for up to a second | the next start is refused |
| Nobody in the same process opens and closes `market.lock` in another way | the market lock | needed | needed | not needed | the lock is gone without a sign |
| The directory is on a local disk | the market lock, `fsync` | with NFS it depends on the server | the same | the same | two servers on one market. The check of the length finds the second one when it writes |
| One kernel sees all programs | the market lock | also for containers on one machine | not from inside a virtual machine | not from inside a virtual machine, as with WSL 2 | the same |

Sources: [fcntl locks on Linux](https://man7.org/linux/man-pages/man2/fcntl_locking.2.html),
[LockFileEx](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-lockfileex),
[locking in SQLite](https://www.sqlite.org/lockingv3.html),
[how to corrupt an SQLite database](https://www.sqlite.org/howtocorrupt.html), which is about locks, links and deleted files as much as about
SQLite, [fsync on Linux](https://man7.org/linux/man-pages/man2/fsync.2.html), and
[fsync in Node's library](https://raw.githubusercontent.com/libuv/libuv/v1.x/src/unix/fs.c).

## What is not covered

- **A disk that dies.** With one machine there is one copy, and a backup has to be on another disk. Three machines have three copies
  ([cluster.md](cluster.md), D83).
- **A log that is gone, empty or too short, if nothing shows it.** A line of `log.chain` does, and the server writes one within a second after an
  event. If the whole directory is gone, the next start makes a new market.
- **A wiped sector at the very end of the log**, if what is missing would fit into one record. It looks like an unfinished write, and is cut off with a
  note, unless `log.chain` already has a line about this record.
- **An older version of this program.** It does not know `market.lock`. This version takes the old lock as well, so an older server is kept out if it
  uses the same path and the same folder for temporary files. The older `recover` asks for no lock at all, and still cuts a damaged log without
  keeping a copy.
- **Somebody who rewrites both the log and `log.chain`.** Neither has a key, so only a line of the chain that was kept elsewhere shows it.
- **A full disk.** Nothing is lost, but the market does not open again until there is some space, because an unfinished write has to be copied before it
  is cut off.
- **Pages that the system drops after a failed `fsync`** and still shows until the next reboot (D49).
