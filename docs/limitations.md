# Limitations

What Sequitur does not do, what it promises only under a condition, and what has not been tried. Entries like D43 refer to
[DECISIONS.md](../DECISIONS.md).

## Scope

- **One symbol.** One process runs the whole market, on a single machine or on each of three.
- **A portfolio project.** It has never handled real money or a real market, and nobody else has reviewed it.
- **No margin and no credit.** The risk gate has static limits per participant: maximum order quantity, maximum position and a price
  collar.
- **No automatic halt.** A person halts the market; it does not stop by itself when prices jump. The orders of a trader who has gone stay in the
  book unless that trader asked for cancel on disconnect, and that timer is the best a server can do from outside. It is not a promise (D88,
  D94).

## Matching and the auction

- In the closing auction, two orders of the same trader can trade with each other. Self-match prevention is for continuous trading only, on
  purpose (D43).
- The auction is modelled on HKEX's closing auction session, but it is not an exact copy: the operator gives the reference price, and the
  random close counts events instead of time, because the engine has no clock.
- **The random close can be predicted.** Its seed is written to the log when that part of the auction begins, and every trader can read the log.
  So a trader can work out at which event the auction will close (D42). To prevent that, the server would have to choose the moment in secret
  and log only the close itself, when it happens.
- A market order has no price limit. The price collar checks only orders that name a price, so a market order can trade far away from the last
  price if the book is thin (D32). The largest order size limits how much.
- An amended order does not keep the self-match mode that it was sent with. If the amendment makes it trade, the default applies: the trader's
  resting order is cancelled (D29, D30).
- Every price, quantity and position is exact up to 2^53 - 1, and so is every trade. An order that would take a trader beyond that is
  refused. Only totals over several traders can be larger: a price level in the feed, or the volume that an auction reports. Those are then
  rounded, because JavaScript numbers are doubles (D54, D74).

## Server and accounts

- An account is a name with a password. Nobody proves who they are, there is no second factor, and only the operator can help a trader who
  has forgotten a password.
- The server speaks plain HTTP. TLS is the job of the host or the tunnel in front of it.
- The limits are per address, so they do not stop somebody who has very many addresses. Nobody from outside has tested the server's security
  ([security.md](security.md)).
- Every trader with a name can read the whole log. It shows which orders belong to the same trader, although not who that trader is. A real
  exchange publishes neither (D58, D91).
- A browser that joins an old market starts from the state that the server sends. It has to trust the server for everything before that, until
  somebody presses "Replay all of them" (D81).
- Every open page keeps one connection to the server. Over HTTP/1.1 a browser opens only six to the same address, so at most six windows of one
  browser can be in the market (D58).
- Without a server, as on the live demo, the web app keeps its log in memory. Reloading the page starts again from the sample log.

## Three machines

- With one machine, the market is gone if its disk dies. With three, it stands still after the loss of the leader until a person has chosen
  another one, two of the machines have to reach each other, and every event is written twice on each machine (D83).
- It was tried with simulated disks and networks, with a model within small bounds, with processes on one computer, and once on three separate
  virtual machines of a cloud. That was a matter of minutes, all three machines were in one region, the network was cut inside a machine, and
  the outdated disk was an old copy of the data folder. [What it showed, and what it did not](cluster.md#on-three-separate-virtual-machines).
- Nobody else has examined it.

## Storage and recovery

- A damaged log can only be refused or cut here, not repaired. The market cannot go on from a good snapshot behind the damage either,
  because every browser replays the log from its first event (D63).
- After a failed `fsync` the exchange stops. Some kernels then drop the unwritten data but still show it to readers, so a restart without a
  reboot trusts data that is not on the disk (D49).
- The market lock has been tested on Linux and on Windows, but not on macOS. On a network drive, or on a folder shared between a virtual machine
  and its host, it may not hold. A second writer is then only noticed when it writes
  ([storage.md](storage.md#what-is-taken-for-granted)).
- A real full disk, killed processes, links and mounts were tried on Linux with ext4 only. No computer with a disk of its own has lost its power
  in a test. One virtual machine was switched off without a shutdown, once.

## What grows

- The server remembers the ref of every command forever, in memory: a few bytes for each, outside the heap (D59, D80). So one market cannot go
  on without an end. [What only grows](monitoring.md#what-only-grows) explains how to work out when it is too much, and what to do then.
- The state hash covers every order id ever accepted, because used ids are kept to refuse reuse. It takes O(R + U), and U only grows, so a
  checkpoint takes longer the older a market is. The server then takes checkpoints less often, but every order waits while it makes one or
  writes a snapshot (D68, D69).
- Opening a market reads its whole log, because that is how damage in old records is found (D63). With a snapshot, most of the log is only
  checked and not parsed (D78), but the time still grows with its length.

## Performance

- With the default sorted array, adding or removing a price level that is not the best takes O(L) in the worst case. The tick ladder avoids that
  inside its band but needs memory for the whole band. A mass cancel takes all of its levels out together (D89).
- The pure `step` copies the whole book for every event. The live path uses `stepInPlace` instead.
- The L2 and L3 feeds compare the whole book before and after each event.
- On a single machine every order waits for its own `fsync`, and the server does nothing else meanwhile. On a disk where that takes
  milliseconds, it sets the limit ([one measurement](development.md#one-measurement)). Orders can share one `fsync` (group commit):
  `--durability group` does that. It is off by default, because after a power cut the start may then have to ask the operator (D98).
  A cluster does not have it.

(L is the number of price levels on one side, R the number of resting orders, U the number of order ids accepted so far.)

## What the checks do not cover

- The TLA+ models are checked within small bounds, which is not a proof for larger markets. That recovery does what its model says was checked by
  hand. The model of matching has no auction, fill-or-kill, post-only or price collar ([tla.md](tla.md)).
- The OCaml engine covers the books, the risk gate, the phases, the auction and the log reader. Snapshots, recovery, feeds and PnL exist only in
  TypeScript.
- The LOBSTER reader has read one real day of one stock. That day has no trading halt and no cross trade, so these are only tested with written
  files. A LOBSTER file cannot show orders from before it starts, hidden orders, or anything below the published levels (D53).
- The simulated disk models power cuts, torn writes, failed `fsync` calls and flipped bits. It does not model a disk that reports success for data
  it did not write.
- A few mutants survive mutation testing. Each one is explained as equivalent in [mutation-notes.md](mutation-notes.md).
- CI runs on Linux only. The test suite was run on Windows by hand.
