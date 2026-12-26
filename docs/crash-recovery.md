# Crash recovery

What happens to a market when the process dies, the power fails or a file is damaged, how recovery works step by step, and how it is
tested. The files themselves, and what to do when a market refuses to open, are described in [storage.md](storage.md).

## What is promised

| Promise | Holds |
|---|---|
| A confirmed command survives the death of the process | always |
| A confirmed command survives a power cut | with the policy `per-event`, the server's default, and with `group`. `batch:N` can lose the last N-1 events; `none` can lose everything since the last snapshot or restart |
| After recovery, the state is exactly the state after some prefix of the log, with the matching hash | always |
| Recovery never invents an event, and never drops one without saying so | always |
| A damaged log is never opened, and never changed, without the operator's decision | always |
| Whatever is cut off the log is kept in a file of its own | always |

All of this relies on the disk and the operating system keeping their own promises. [storage.md](storage.md#what-is-taken-for-granted)
lists each assumption, and what happens if it is wrong.

## How recovery works

The durable exchange (`DurableExchange`; try it with `npm run simulate -- --dir <dir>`) keeps two kinds of files in one directory:
`log.ndjson`, the event log, and `snap-<seq>.json`, the snapshots.

1. **Log first, then apply.** Every command is appended to the log before the engine applies it. Each record carries a CRC-32 of its
   own text (log format v3). The durability policy decides when the log is synced to disk: `per-event` (before the event is applied),
   `group` (the same, but orders that arrive together share one sync, and none is confirmed before it),
   `batch:N` (every N events) or `none`. A failed `fsync` stops the exchange. It is never retried, and the stopped exchange refuses
   everything until it is reopened.

2. **Snapshots.** Every N events, the state is written to a snapshot: temporary file, `fsync`, rename, `fsync` of the directory. A
   snapshot holds the canonical state, its SHA-256 hash and the sequence number it belongs to. The log is flushed first, so a snapshot
   is never ahead of the log. The server writes one only when the log has grown by a quarter since the last one. In between it moves a
   mark along: an empty file, `log.mark-<seq>`, whose name says how long the log was.

3. **Recovery** (`npm run recover -- <dir>`, also run by `DurableExchange.open`):
   - Before anything else, the program takes the market's lock, so that no second program works on the same files.
   - Take the newest snapshot that decodes and whose hashes match its content.
   - Read the log in pieces, up to the first record that is torn (has no newline), fails its checksum, does not parse, or is out of
     sequence.
   - Look at what follows the last good record. A crash can leave one unfinished write there. Nobody was told that this command
     counts, so it is copied to `log.cut-<seq>` and then cut off.
   - Anything else was complete once and is damaged now. So is a log that ends before its newest snapshot or mark. **In that case
     recovery changes nothing and does not open the market.** It says where the damage is and what is still good.
   - Compare the log with `log.chain`, which holds the log's SHA-256 after some of its events. If somebody has changed an event and
     corrected its checksum, it is no longer the same log, and it is refused as well (D97).
   - If the snapshot belongs to this log, the engine replays the records after it. Otherwise an older snapshot is tried, and without
     any the engine replays the whole log.
   - Sync the log and the directory, so that everything that was just read is really on the disk.

4. **After damage** a person has to decide, because confirmed events are at stake. Either put a good copy of the log back, or continue
   without everything after the damage: `npm run recover -- <dir> --accept-loss`. What that cuts off is kept too, and later snapshots
   are renamed to `<name>.stale`. From here on the log follows another history, so those snapshots must never look usable again.

A record whose checksum is right but whose content this version does not know was written by a newer version. Recovery then refuses the
log and changes no file, instead of cutting off good events (D59).

## The simulator

```bash
npm run sim -- --seeds 500
```

This runs the real durable exchange against a simulated disk, once per seed (`src/sim`, D48). The Crash test tab of the
[web app](https://vikramyadav1404.github.io/sequitur-exchange/) shows the same runs step by step. (`npm run simulate` is something else: it
only writes a sample workload to a log.)

1. **Plan.** A seeded generator (mulberry32) picks the durability policy, the snapshot interval and a list of steps: submit a command
   of any type, including risk settings and phase changes; take a snapshot; cut the power; make the n-th `fsync` from now fail; flip a
   bit in the log or in a snapshot; or kill and restart the process. Each seed also decides how often each fault happens. Nothing else
   is random, and the clock is the step number, so a seed always gives the same run.

2. **Oracle.** A plain in-memory engine receives the same events. While the exchange runs, every output and the state must be identical
   in both.

3. **After every restart** the recovered state must be the oracle's state after some prefix of the events, and the log must hold
   exactly those records. The prefix must be the longest one that is still undamaged on the disk.
   - No acknowledged event may be missing with `per-event`, and at most the last N-1 with `batch:N`. None may be missing under any
     policy if the process died without a power cut, or if a snapshot or an earlier restart had already covered it.
   - After a power cut no snapshot may be ahead of the log. After a failed `fsync` the exchange must refuse to go on.
   - A log with a damaged record must be refused without a change; the simulator then accepts the loss, as an operator would. Every
     other log must be opened.
   - What a restart cuts off the log must be in another file that survives the next power cut.

4. **When a seed fails**, the simulator drops steps from its plan for as long as the run still fails. It then prints the steps that are
   left, what happened at each one, and the command that runs them again: `npm run sim -- --seed <seed> --steps <steps> --trace`.

The tests also break the exchange on purpose, one promise at a time, and check that the simulator notices. It found the bugs B3 to B7 in
the [bug diary](../BUG_DIARY.md). CI runs a fixed range of seeds on every push; a larger range is a GitHub Actions workflow that is
started by hand.

## The model

The simulator tries many orders of events, but not all of them. A [TLA+ model](tla.md) of the log, the snapshots and recovery does, within
small bounds. For every important step there is a variant of the model with that step left out, and each variant must break a named
promise. That shows that the model can fail at all.

## Fault-injection tests

`test/storage` checks the code at every point where something can go wrong: it cuts the log at every offset, flips every bit of a small
log, stops a recovery before each of its steps, and cuts the power on an in-memory file system that keeps only what was synced.
`npm run stress` does the same kind of thing at full size, with real processes and a real disk.

## What is not covered

- A disk that reports a write as done and has not done it. The simulator does not model that.
- The loss of the only disk. With one machine there is one copy; [three machines](cluster.md) keep three.
- Pages that some kernels drop after a failed `fsync` and still show until the next reboot (D49).

The complete list is in [limitations.md](limitations.md).
