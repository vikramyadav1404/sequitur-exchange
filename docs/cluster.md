# Three machines, one market

The market can run on three machines (D83 to D86). Then a confirmed order is on two disks, one machine can fail or burn, and the market goes on. This page says
what that promises, how it works, and what the operator does. The older [three-machines.md](three-machines.md) is the design that this comes from.

It is a small implementation of a known protocol, tried as this page says at its end. Nobody else has examined it, and nobody has used it for real.

## What it promises, and what it does not

| | |
|---|---|
| **A confirmed order stays**, at its place, if one machine dies together with its disk | yes |
| **An order counts once**, however often it is sent and to whichever machine | yes, if it has a ref (D59) |
| **All machines have the same market**: same events, same order, same state | yes. One that differs stops, and says so |
| **An old leader confirms nothing** once another one leads | yes |
| With two of three machines the market goes on | yes, if one of them leads |
| With **one** of three machines, or if no two reach each other | **the market stands still.** Nothing is confirmed, nothing gets lost |
| If the leader dies | **the market stands still until the operator chooses another one.** No machine does that by itself |
| Two machines that burn at the same time | what only these two had is lost |
| A machine that lies, or an attacker who has its keys | not covered |

Three processes on one computer are good for trying it out. They share a disk, the power and a network, so they protect nothing.

## The words

The words of Raft are used here; three-machines.md has others: leader = main, follower = helper, term = period, committed = confirmed.

| An entry is | when |
|---|---|
| received | the leader has it in its memory |
| persisted | it is in the journal of a machine, and fsync has returned |
| replicated | it is persisted on a second machine |
| committed | the leader **knows** that, and an entry of its own term at or behind it is replicated as well. From now on it survives the loss of any one machine |
| applied | it is in the log of this machine, and its engine has seen it |
| confirmed | the sender has his answer. The leader gives it after it has applied the entry |

An answer from the network alone never commits anything. What counts is the question of a follower for what comes **behind** an entry: it only asks that when the
entry is on its disk.

## How it works

```
 trader --- order ---> any machine --- (if it is not the leader) ---> LEADER
                                                                        | 1. checks the order, gives it its number and time
                                                                        | 2. journal, fsync
              FOLLOWER <------------------- entry ----------------------+
   3. journal, fsync                                                    |
              FOLLOWER ---- "what comes behind it?" ------------------->| 4. on two disks: committed
                                                                        | 5. log.ndjson, fsync, engine
 trader <-------------------------- confirmed --------------------------+ 6. answers
              FOLLOWER <--------- "committed up to here" ---------------+ 7. log.ndjson, fsync, engine
```

### Files

| File | What | |
|---|---|---|
| `log.ndjson`, `snap-*.json`, `names.key` | the market, **exactly as with one machine** | only what is committed gets here, so nothing in it is ever taken back |
| `journal.ndjson` | entries with their terms, committed or not | its end can be dropped if another leader has something else there |
| `member.json` | which machine this is, the newest term that it knows, and whom it has voted for in it | written before anybody is told |

The format of the log has not changed. A copy of the directory without the last two files is an ordinary market.

### Choosing a leader

The operator asks a machine to lead. It asks the others first if they would vote for it, which changes nothing. Then it takes the next term, votes for itself, writes that down,
and asks in earnest. A machine votes once in a term, and only for somebody whose journal is not older than its own: a newer last term, or the same and
not fewer entries. One other vote is enough. Then it writes an entry of its own; when that is committed, everything before it is, too, and it takes orders.

So **with `lead` the operator can't lose a confirmed order**. A machine that has less than what is committed gets no votes. If two operators ask two machines at the
same time, at most one of them wins in each term.

**`lead --alone` can.** It needs no votes, so what only the two others had is gone. That is why it is refused unless both others say that they are new. But every
empty folder says that, also one that somebody has emptied by mistake. It is for the first start, and for the day when [two machines have burned at once](#two-machines-have-burned-at-once).

### The fence

Every message says the newest term that its sender knows. Whoever hears of a newer one writes it down and is not the leader any more. A leader that was cut off
does not hear anything, but it can't commit either, because nobody asks it for entries: the others follow the new one, and refuse
its answers. After a start no machine is the leader, whatever it was before.

### If machines differ

A follower that has entries that the leader does not have drops them, as long as they are not committed. If something **committed** differs, something is very wrong: a
disk, somebody who has written to the files, or a mistake in this program. Then the machine goes into **quarantine**: it does not vote, does not follow
and does not lead, also after a restart. The machines also compare their state hashes all the time.

### A machine that is far behind, or new

The journal only goes back some thousand entries. Whoever needs more gets the events from the leader's log, runs each one through its own engine, and then takes over the
place in the journal. It gets no snapshot: a snapshot would have to be believed, and the log is needed anyway. Until it is done it does not count.
If it stops in the middle, it goes on from there. Its own snapshots are made like on a single machine.

An empty machine first asks **both** others which terms there are, because it does not know what the one before it has promised. So it can only join if both are there.

### A machine that has started again

It can't know if its folder is the newest one that it has written, or an old copy that somebody has put there. In an old copy votes and entries are missing that the others have counted. So after **every** start a machine is
`unsure`: it follows, but does not vote, lead or count, until both others have told it which term they know and how far their journals go (D90). That takes a moment. If they had more than it has, it
votes only for somebody who has that, too.

If one of the others is gone for good, nobody can tell it that, and it waits. Then only a person can know: [a machine is unsure](#a-machine-is-unsure).

## Watching the machines

`GET /readyz` on each machine says if it can take orders, and `GET /metrics` how far the others are, if there is a leader, and how long orders wait for their confirmation: [monitoring.md](monitoring.md).

## Security

- **Only machines that know the key get in.** They speak TLS with keys that both sides have (TLS-PSK, with fresh keys for every connection), and every pair of machines
  has a key of its own. So nobody in between can read or change anything, an old message can't be sent again, and machine 2 can't pretend to be machine 3.
- The proxy with TLS in front of the web pages does **not** protect these connections. They have their own port, and do that themselves.
- **The keys are in `cluster.json`.** Whoever has the one of a machine can vote and confirm in its name. The one of the operator can choose a leader and
  look, and nothing else.
- **Changing keys**, without a stop: add the new key behind the old one in both files of the pair and restart both machines, one after the other. Then put it first in
  both, restart again, then take the old one away, and restart a last time. A new one:  `node -p "crypto.randomBytes(32).toString('hex')"`
- The port of the machines (7001 above) should only be open for the two others and the operator. Everybody who reaches it can try to connect; without a key that costs him
  a handshake, and at most 64 connections are open at once.
- The machines trust each other. One of them that was taken over can stop the market, can read everything, and as the leader can write what it likes.

What is known about TLS-PSK: Node's own documentation says that few programs use it, that OpenSSL has had mistakes in it, and that one should think about certificates first. It was
chosen because certificates need a program that makes them, and somebody who renews them.

## A guide for the operator

`npm run cluster -- state` shows everything that you need. It ends with one line: who leads and if there are enough machines, `NO LEADER`, or `NO QUORUM`.
Every machine also writes one line of JSON for every change to its error output: `leader`, `ready`, `no leader`, `the leader does not answer`, `dropped`, `sure`, `not sure`, `trusted`, `quarantine`, ...

### The first start

1. Once, on your own computer:  `npm run cluster -- init --nodes 10.0.0.1:7001,10.0.0.2:7001,10.0.0.3:7001`
2. Bring each `cluster.json` to its machine over a way that you trust, and delete it on your computer. Keep the one of the operator. On Linux:  `chmod 600 cluster.json`
3. Machine 1:  `npm run serve -- --cluster cluster.json --dir <folder> --first`. The folder is empty, or it has the market that you already have. **Make a copy of it before.**
4. Machines 2 and 3, each with an empty folder:  `npm run serve -- --cluster cluster.json --dir <folder>`
5. `npm run cluster -- lead 1 --alone --config operator/cluster.json`
6. `state`, until all three count.

For the web pages the usual settings are needed as well: `--name` and `--proxy`, or `--lan` (see [security.md](security.md)). Every machine shows the page and takes orders.
Give all of them the same `SEQUITUR_OPERATOR_KEY`. Their clocks have to be right within a minute or so, because tokens have times. The history never depends on them.

### Every day

| | |
|---|---|
| Stop one machine | Ctrl+C or SIGTERM. If it leads, choose another leader first, so that the market does not stand still |
| Start it again | the same command as before, **without** `--first`. It counts when both others have answered it. If one of them is gone: [a machine is unsure](#a-machine-is-unsure) |
| Stop trading for a while | halt the market ([halt.md](halt.md)), not the machines. A halt is confirmed like an order, and the next leader goes on with it |
| How far is a follower? | `state`: "12 entries behind machine 1". A few are normal while orders come |
| New version of the program | one machine after the other, the leader last; wait until each one counts again |

Why the leader last: a machine does not confirm an event that it can't read, and an old version can't read what only a new one knows, for example an amend by the whole quantity
(D87), a trading halt (D88) or a disabled trader (D92). If the leader is new and both followers are old, such an event is not confirmed, and nothing behind it, until one of them has the new version, too. Its sender hears `not confirmed`.
Nothing is lost, but the market stands still. If only one follower is old, the market goes on without it.

A machine with an older version keeps the timer of a trader who wants his orders cancelled when he is gone (D94), but does not know what it is: as the leader it cancels nothing, and as a follower it does not tell the leader whom
it has heard, so the leader can take somebody for gone who is connected to it. So update all three before the first trader uses it. An old version knows no address for it, so nobody can set it there.

It is the same with passwords (D95): a machine with an older version keeps the lines, but if it leads and somebody signs out elsewhere there, the new line has no password in it. So update all three before the first trader sets one.

### The leader is gone

1. `state`. Choose the machine with the newest entries.
2. `npm run cluster -- lead 2`. If it says that another one has more, ask that one.
3. You do not have to know if the old leader is dead, slow or cut off. It can't confirm anything any more, and follows by itself when it is back.

If nothing helps, look if two machines reach each other. A single one can never lead, and that is right.

### A machine has burned, or its disk is damaged

It says why it does not start: `is damaged`, `events are missing`, `does not know any more what it has promised`.

1. If it was the leader, choose another one.
2. Copy its folder away if there is anything left. **Do not put an old copy back.** Such a machine has forgotten what it has promised. It finds that out by itself as long as both others are there (D90), but an empty folder
   is always right, and an old copy never is.
3. Start it with an **empty** folder and its `cluster.json`. It gets everything by itself. Both others have to be there.
4. Wait until `state` says that it counts. Until then no other machine may be lost.

### A machine is unsure

`state` says `unsure`, and which machine has not answered it. It has started again and can't know if its folder is an old copy.

1. **The other machine is only off or cut off**: bring it back. Then everything goes on by itself.
2. **It is gone for good**, and you know that nobody has put an old copy into the folder of the one that waits: `npm run cluster -- trust <the one that waits>`. If both that are left have started again, both
   need it. Then `lead` as usual, and an empty machine in place of the one that is gone.
3. **It could be an old copy**, or you do not know: do not say `trust`. Confirmed orders could be lost, and nobody would notice. If the third machine never was off, make this one empty and let it join. If you have nothing
   else, compare the logs of both (`npm run replay -- <copy>/log.ndjson`), and go on with the longer one: [two machines have burned at once](#two-machines-have-burned-at-once).

The same helps if `lead` says that a machine `has less than another machine had when it started`, and the one that had more is gone for good.

### A machine is in quarantine

`state` says after which event it differs, and from whom. It is not clear by that which one is right.

1. Stop the market if you can, and copy all three folders.
2. Compare:  `npm run replay -- <copy>/log.ndjson` for all three. Two that say the same are most likely right.
3. If it is the one in quarantine that is wrong: replace it, as above. If it is the leader: choose the third machine, and replace the old leader.
4. The state is only a result of the log. If the logs are the same and the states are not, it is a mistake in the program or a computer that calculates wrongly.

### Two machines have burned at once

What only these two had is lost, and nobody can say what that was. If you want to go on with what the last one has:

1. Copy its folder.
2. Start two empty machines in place of the others.
3. `npm run cluster -- lead <the last one> --alone`. It refuses unless both others say that they are new.

### From a backup

All three are lost, and there is a copy of a folder. Take `member.json` and `journal.ndjson` out of it: what is left is an ordinary market, up to the last committed event of
that time. Look at it (`npm run replay`), and begin a new cluster with it (`init`, `--first`). Never bring a copy into a cluster that still runs.

### Things that are refused

- `npm run serve`, `recover` and `simulate` do not open the folder of a machine: what they write would be in one of three markets.
- `--first` works once. `--durability` can only be `per-event`. `--new-names-key` is not possible, because the key has to be the same everywhere.
- `init` does not write into a folder that has something in it.

## What it costs

- Every order waits for the way to a follower, for its disk, and for the way back; for the faster one of the two.
- Every event is written twice on every machine: into the journal and into the log.
- It does not make the market quicker, and does not let it take more orders. Measure it:  `npm run bench:server` for one machine.

## How it was tried

| | |
|---|---|
| `npm test` | every rule by itself, 250 seeds of the simulator, all orders of steps within very small bounds, and three machines with real connections |
| `npm run cluster:sim -- --seeds 10000` | the real protocol, journal, market and engine on simulated disks: power cuts, lost, late and doubled messages, cut networks, full and damaged disks, burnt machines, old copies of a disk |
| `npm run cluster:sim -- --all` | every order of steps within small bounds, with the real code of the protocol |
| `npm run tla` | the protocol as a TLA+ model ([tla.md](tla.md)) |

With real processes, by hand, on one Linux computer: each with a network and a file system of its own (`ip netns`, `unshare`, a loop device), killed, frozen, cut off, with a full disk, with a disk
that can't be written, burnt, and with a slow network. These three shared one computer and one real disk.

### On three separate virtual machines

Once, on 26 December 2026: three small Linux machines at Azure, each with a disk of its own, in one availability set, with which Azure spreads them over several physical servers. A trader on
each of them sent orders all the time, and sent an order again, with the same ref, until it was confirmed. A script played the operator.

| What was done | What was seen |
|---|---|
| The program of the leader was killed (`kill -9`) | the operator chose another leader, the market went on, and the old one came back as a follower |
| The leader was cut off from both others | the operator chose another leader, and with it the market went on. The old one still took itself for the leader, got new orders, and confirmed none of them. When the network was back it dropped the entry that only it had, and followed |
| The whole machine of the leader was switched off from outside, without a shutdown | the operator chose another leader, and the market went on. The machine started again, had every entry from before, and counted again |
| One machine got an old copy of its data folder back, while another one was behind, and the only one with the newest orders was off | neither of the two could be made the leader, and nothing was confirmed. When the third one was back, it led, and the others got from it what they did not have |

At the end the three logs were the same, byte for byte, a replay gave the same state on each machine, and `npm run chain` found nothing wrong. Every order that had been confirmed to
a trader was in the log, at the place that he had been told, and none was there twice.

What this does **not** show:

- **All three were in one region**, and two of them shared a fault domain, which means a power supply and a network switch. Nothing is known about machines that are far apart, or about a region that fails.
- **No machine became the leader by itself.** The operator chose every new one, as it is meant to be (D84). The script asked at once, because it knew what was coming. A person needs longer, and the market stands still until then.
- **The network was cut inside a machine**, with rules of its firewall that dropped everything to and from the two others, except ssh. No cable was pulled and no switch failed.
- **The old disk was an old copy of the data folder**, not the image of a whole disk that somebody has put back.
- **Switching off a virtual machine is not pulling the plug** of a computer with its own disk. The disk of such a machine is a service of the cloud and goes on without it.
- **It took minutes**, with three traders and one trouble at a time. It was no long run, no heavy load, and no real use.
- **Nothing repeats it.** It is not part of `npm test`, so it speaks only for the program as it was on that day.
