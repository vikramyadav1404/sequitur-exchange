# Storage: the files of a market, and what they rely on

How recovery works is in the [README](../README.md#how-recovery-works), why it works like that in D37 to D41, D49, D63 and D64 of
[DECISIONS.md](../DECISIONS.md). This page is for somebody who runs a market: which files there are, what to do if a
market does not open, and what the code takes for granted about the operating system and the disk.

## The files in a market directory

| File | What it is | May it be deleted? |
|---|---|---|
| `log.ndjson` | the event log, the truth about the market | never |
| `snap-<seq>.json` | the state after event `<seq>`, to start faster; a large one is written in lines (D69) | yes, while nothing has the market open; the start then replays more |
| `log.mark-<seq>` | empty; its name says that the log had at least `<seq>` events | better not: it shows if the end of the log is gone |
| `*.tmp`, `names.key.part` | a file that was not finished when the process ended | yes, while nothing has the market open |
| `log.cut-<seq>` | what recovery has cut off the log; `<seq>` is the number of the first record in it | when nobody needs it any more |
| `snap-<seq>.json.stale`, `log.mark-<seq>.stale` | a snapshot or a mark that was ahead of the log when a loss was accepted | when nobody needs it any more |
| `market.lock` | the lock of the program that has the market open; it is always empty | no: see [the lock](#one-program-per-market) |
| `names.key` | a secret: the key for the names of the traders, and behind it one line for everybody who has sent a command (D75), which says whose pseudonym is whose (D91) and has the record of his password (D95), and for everybody who wants his orders cancelled when he is gone (D94) | no: all traders would lose their names, and nobody could say any more whose orders are whose |
| `member.json`, `journal.ndjson` | only on a machine of a cluster: what it has promised to the others ([cluster.md](cluster.md)) | never while it is in the cluster. Without both the directory is an ordinary market again |
| `operator.link` | a secret: the link for the operator, if others can reach the server ([security](security.md)) | yes; the next start makes a new one |

A second file of the same kind has a number in its name, for example `log.cut-000000000010.2`. Nothing is ever replaced.

## What recovery finds, and what it does

| Behind the last good record of the log | Can a crash leave it? | What happens |
|---|---|---|
| nothing | yes | the market opens |
| one record without its end | yes | it is copied to `log.cut-<seq>` and cut off, the market opens and says so |
| one record with a whole sector that reads as zeros | yes | the same |
| a whole line that can't be read, also if it is the last one | no | refused |
| several lines, good or not | no | refused |
| a good record with the wrong number (one is missing, or there twice) | no | refused |
| a record of a newer version, with the right checksum | - | refused (D59); accepting a loss does not help |

And whatever the log looks like: if there is a snapshot or a mark that is ahead of it, or if it is gone and there is one, the market
is refused. A snapshot that can't be used, but is not ahead of the log, is named and left where it is, and an older one or the whole log
is used instead.

## If a market is refused

Nothing has been changed, so there is no hurry.

1. Copy the whole directory to another place first.
2. Read the message. It says where the damage is, how many good records are behind it and which snapshot is still good.
3. **Is there a good copy of the log**, for example a backup? Put it in the place of `log.ndjson`. It may be older than the
   damaged one. Then the later events are missing, and the market is refused again as long as there is a snapshot or a mark of them; go on
   with step 4. A snapshot from another history does no harm: it names the log that it belongs to, and is not used. One that an
   older version has written does not, so the start first makes sure that the log gives the same state.
4. **If there is none**, `npm run recover -- <dir> --accept-loss` goes on after the last good record before the damage. All
   later events do not count any more, also the undamaged ones, and the next event gets the number of the first one that was
   lost. So this is a decision about confirmed orders, and not a repair.

The old log can always be put together again. If the damage was at record 10:

```bash
head -n 9 log.ndjson > old.ndjson && cat log.cut-000000000010 >> old.ndjson
```

`npm run replay -- <file>` reads a log, also the one of a running market, and never changes anything.

### If this version gives other answers

Versions before D70 refused some orders that the position limit allows, and versions before D74 rounded positions above 2^53 lots. If a
market was run by such a version, and that has happened in it, the message says so and names the event. Nothing is damaged. Either go on with the older version, or move the snapshots away and
start again: then the log is replayed with the right rule, and these orders count as accepted, although their senders were told otherwise.

To find this out, the first start after the update replays the whole log, if a position limit was set after the first event, or if
all orders together were for more than 2^53 lots. That can take
minutes in a market with a long log and many resting orders. It writes a new snapshot then, and later starts are as fast as before.

### Going back to an older version

An older version opens a market of a newer one as long as there is nothing in the log that it does not know. The first event that it can't read stops it: it says that a newer version has written it, and
changes no file. The amend by the whole quantity (D87), a halt, the cancel of all orders (D88), and a disabled trader (D92) are such events. So make a copy of the folder before an update, if you may want to go back. The copy is worth as much as it was at that moment: the
orders that came later are not in it.

## One program per market

`serve`, `recover` and `simulate --dir` take the lock on `market.lock` before they read anything else, and keep it until they end.
No other program writes to a market, and the ones that write a new file (`--out`, `--checkpoints-out`) refuse a `log.ndjson` that is there.
If another program has it, they say so and stop with exit code 2. Deleting the file does not help against that message: it only
makes it possible to open the market twice. (If that happens, the first program that writes wins, and the other one stops at
its next command, before it writes.) After a crash there is nothing to clean up.

## What is taken for granted

All of this was tried on Linux with ext4 only: with real processes, `kill -9`, links, mounts, namespaces like the ones of a second
container, a full disk, and system calls that were made to fail. No power was cut. Windows and macOS were not tried. What stands
here about them was read, and "?" means that nobody has looked it up.

| Assumption | Who needs it | Linux | macOS | Windows | If it is wrong |
|---|---|---|---|---|---|
| What `fsync` has confirmed survives a power cut | everything | yes, if the disk does not lie about its cache | Node asks for `F_FULLFSYNC`, and for less if the disk can't do that | `FlushFileBuffers` | confirmed events can be lost. The start notices a gap, but an end that is missing only if there is a snapshot of it |
| `fsync` of a directory makes the names in it durable | the log's name, snapshots, `log.cut-*` | yes | ? | there is no such call, `fsyncDir` does nothing (D49) | after a power cut a new file can be missing, also a new log |
| `rename` replaces a file as a whole | snapshots, `log.cut-*` | yes | ? | not promised | a half file under a real name; a snapshot shows it by its hash |
| A sector of 512 bytes is written as a whole or not at all | telling an unfinished write from damage | usual | usual | usual | a start is refused although nothing was lost |
| Bytes that were not written read as zeros | the same | yes | ? | ? | the same |
| With `batch:N` and `none`, later records do not get to the disk before earlier ones | the same | usual | ? | ? | a start is refused although nothing was lost that was promised |
| A lock ends with its process | the market lock | yes (fcntl) | yes (fcntl) | yes (LockFileEx), but it can take a moment, so a start waits for up to a second | the next start is refused |
| Nobody in the same process opens and closes `market.lock` in another way | the market lock | needed | needed | not needed | the lock is gone without a sign |
| The directory is on a local disk | the market lock, `fsync` | with NFS it depends on the server | the same | the same | two servers. The check of the length finds the second one when it writes |
| One kernel sees all programs | the market lock | also for containers on one machine | not from inside a virtual machine | not from inside a virtual machine, as with WSL 2 | the same |

Where this comes from: [fcntl locks on Linux](https://man7.org/linux/man-pages/man2/fcntl_locking.2.html),
[LockFileEx](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-lockfileex),
[locking in SQLite](https://www.sqlite.org/lockingv3.html) and
[how to corrupt an SQLite database](https://www.sqlite.org/howtocorrupt.html), which is about locks, links and deleted files as much
as about SQLite, [fsync on Linux](https://man7.org/linux/man-pages/man2/fsync.2.html), and
[fsync in Node's library](https://raw.githubusercontent.com/libuv/libuv/v1.x/src/unix/fs.c).

## What is not covered

- **A disk that dies.** With one machine there is one copy, and a backup has to be on another disk. Three machines have three
  copies ([cluster.md](cluster.md), D83).
- **A log that is gone, empty, or ends too early, before there is a snapshot or a mark that shows it.** The server writes a snapshot
  at every normal stop, and one of the two after every thousandth event. Until the first one a log without its end looks like a shorter market.
- **A sector at the very end of the log that is wiped**, if what is missing would fit into one record: it looks like an unfinished
  write, and is cut off with a note.
- **An older version of this program.** It does not know `market.lock`. This version takes the old lock as well, so an older
  server is kept out if it uses the same path and the same folder for temporary files. The older `recover` asks for no lock at
  all, and it still cuts a damaged log without a copy.
- **Somebody who changes the files on purpose.** The checksums have no key.
- **A full disk.** Nothing is lost, but the market does not open again until there is some space: an unfinished write has to be copied
  before it is cut off.
- **Pages that the system drops after a failed fsync** and still shows until the next reboot (D49).
