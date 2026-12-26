# Three machines, one market

The market can run on three machines (D83 to D86). A confirmed order is then on two disks, any one machine can fail or burn, and the market can go on. This guide
says what that promises, how it works, and what the operator does. An older design, [three-machines.md](three-machines.md), is where this one comes from.

The protocol is Raft's, implemented here from scratch, with three things left out: no machine starts an election by itself, the number of machines is fixed, and
machines do not send each other snapshots (D83, D84). [How it was tried](#how-it-was-tried) is described at the end. Nobody else has reviewed it, and it has never been
used for real.

## What it promises, and what it does not

| Promise | Does it hold? |
|---|---|
| **A confirmed order stays** in its place if one machine dies together with its disk | yes |
| **An order counts once**, however often it is sent and to whichever machine | yes, if it has a ref (D59) |
| **All machines have the same market**: the same events, order and state | yes. A machine that differs stops, and says so |
| **An old leader confirms nothing** once another one leads | yes |
| With two of three machines the market goes on | yes, if one of them leads |
| With **one** of three machines, or if no two can reach each other | **the market stands still.** Nothing is confirmed, and nothing is lost |
| If the leader dies | **the market stands still until the operator chooses another one.** No machine does that by itself |
| Two machines burn at the same time | what only these two had is lost |
| A machine lies, or an attacker has its keys | not covered |

Three processes on one computer are good for trying it out. They share a disk, the power and a network, so they protect nothing.

## The words

This page uses the words of Raft. [three-machines.md](three-machines.md) has others: leader = main, follower = helper, term = period, committed = confirmed.

| An entry is | when |
|---|---|
| received | the leader has it in its memory |
| persisted | it is in the journal of a machine, and `fsync` has returned |
| replicated | it is persisted on a second machine |
| committed | the leader **knows** that, and an entry of its own term at or after it is replicated as well. From now on it survives the loss of any one machine |
| applied | it is in the log of this machine, and its engine has processed it |
| confirmed | the sender has the answer. The leader gives it after it has applied the entry |

An answer from the network alone never commits anything. What counts is that a follower asks for what comes **after** an entry: it only does that when the entry is on its
disk.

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

| File | What it is | Note |
|---|---|---|
| `log.ndjson`, `snap-*.json`, `names.key` | the market, **exactly as with one machine** | only what is committed gets here, so nothing in it is ever taken back |
| `journal.ndjson` | entries with their terms, committed or not | its end can be dropped if another leader has something else there |
| `member.json` | which machine this is, the newest term it knows, and whom it voted for in that term | written before anybody is told |

The format of the log is the same as with one machine. A copy of the directory without the last two files is an ordinary market.

### Choosing a leader

The operator asks a machine to lead. It first asks the others whether they would vote for it, which changes nothing. Then it takes the next term, votes for itself, writes that
down, and asks for real votes. A machine votes once in a term, and only for a machine whose journal is not older than its own: a newer last term, or the same term and
no fewer entries. One other vote is enough. The new leader then writes an entry of its own. When that entry is committed, everything before it is committed too, and
the leader takes orders.

So **with `lead` the operator can't lose a confirmed order**. A machine that has less than what is committed gets no votes. If two operators ask two machines at the same time, at
most one of them wins in each term.

**With `lead --alone` the operator can.** It needs no votes, so whatever only the two others had is gone. That is why it is refused unless both others say that they are new. But every
empty folder says that, even one that somebody has emptied by mistake. It is for the first start, and for the day when
[two machines have burned at once](#two-machines-have-burned-at-once).

### The fence

Every message carries the newest term that its sender knows. A machine that hears of a newer one writes it down, and is not the leader any more. A leader that was cut off does not hear
anything, but it can't commit either, because nobody asks it for entries: the others follow the new leader, and refuse its answers. After a start no machine is the
leader, whatever it was before.

### If machines differ

If a follower has entries that the leader does not have, it drops them, as long as they are not committed. If something **committed** differs, something is very wrong: a disk, somebody who
wrote to the files, or a mistake in this program. The machine then goes into **quarantine**: it does not vote, follow or lead, not even after a restart. The machines also
compare their state hashes all the time.

### A machine that is far behind, or new

The journal only goes back some thousand entries. A machine that needs more gets the events from the leader's log, runs each one through its own engine, and then takes over its place in
the journal. It gets no snapshot, because it would have to trust a snapshot, and it needs the log anyway. It does not count until it is done. If it stops in the
middle, it goes on from there. It makes its own snapshots, as on a single machine.

An empty machine first asks **both** others which terms there are, because it does not know what the machine before it promised. So it can only join if both are there.

### A machine that has started again

After a restart, a machine can't know whether its folder is the newest one that it wrote, or an old copy that somebody put there. In an old copy, votes and entries are missing that the
others have counted. So after **every** start a machine is `unsure`. It follows, but does not vote, lead or count, until both others have told it which term they know and how far
their journals go (D90). That takes a moment. If they had more than it has, it votes only for a machine that has that too.

If one of the others is gone for good, that machine can't answer, and this one waits. Only a person can decide then: see [A machine is unsure](#a-machine-is-unsure).

## Watching the machines

`GET /readyz` on each machine says whether it can take orders. `GET /metrics` says how far the others are, whether there is a leader, and how long orders wait for their confirmation. See
[monitoring.md](monitoring.md).

## Security

- **Only machines that know the key get in.** They speak TLS with keys that both sides have (TLS-PSK, with fresh keys for every connection), and every pair of machines has a key of its
  own. So nobody in between can read or change anything, an old message can't be sent again, and machine 2 can't pretend to be machine 3.
- The proxy with TLS in front of the web pages does **not** protect these connections. They have a port and a protection of their own.
- **The keys are in `cluster.json`.** Whoever has the file of a machine can vote and confirm in its name. The operator's file can choose a leader and look at the state, and nothing
  else.
- **Changing keys** works without stopping the market: add the new key after the old one in both files of the pair, and restart both machines, one after the other. Then put it first in both,
  restart again, remove the old one, and restart a last time. This makes a new key: `node -p "crypto.randomBytes(32).toString('hex')"`
- The port of the machines (7001 in the example below) should only be open for the two others and the operator. Anybody who reaches it can try to connect. Without a key that ends after a
  handshake, and at most 64 connections are open at once.
- The machines trust each other. If one of them is taken over, it can stop the market, read everything, and as the leader write what it likes.

About TLS-PSK: Node's own documentation says that few programs use it, that OpenSSL has had mistakes in it, and that one should consider certificates first. It was chosen because
certificates need a program that makes them, and somebody who renews them.

## A guide for the operator

`npm run cluster -- state` shows everything you need. It ends with one line: who leads and whether there are enough machines, or `NO LEADER`, or `NO QUORUM`. Every machine also writes one
line of JSON for every change to its error output: `leader`, `ready`, `no leader`, `the leader does not answer`, `dropped`, `sure`, `not sure`, `trusted`, `quarantine`, ...

### The first start

1. Once, on your own computer: `npm run cluster -- init --nodes 10.0.0.1:7001,10.0.0.2:7001,10.0.0.3:7001`
2. Bring each `cluster.json` to its machine in a way that you trust, and delete it on your computer. Keep the operator's file. On Linux: `chmod 600 cluster.json`
3. Machine 1: `npm run serve -- --cluster cluster.json --dir <folder> --first`. The folder is empty, or it has the market that you already have. **Make a copy of that market first.**
4. Machines 2 and 3, each with an empty folder: `npm run serve -- --cluster cluster.json --dir <folder>`
5. `npm run cluster -- lead 1 --alone --config operator/cluster.json`
6. `npm run cluster -- state`, until all three count.

The web pages need the usual settings as well: `--name` and `--proxy`, or `--lan` (see [security.md](security.md)). Every machine shows the page and takes orders. Give all of them the same
`SEQUITUR_OPERATOR_KEY`. Their clocks have to be right within a minute or so, because tokens contain times. The history never depends on the clocks.

### Every day

| Task | What to do |
|---|---|
| Stop one machine | Ctrl+C or SIGTERM. If it leads, choose another leader first, so that the market does not stand still |
| Start it again | the same command as before, **without** `--first`. It counts once both others have answered it. If one of them is gone, see [A machine is unsure](#a-machine-is-unsure) |
| Stop trading for a while | halt the market ([halt.md](halt.md)), not the machines. A halt is confirmed like an order, and the next leader keeps it |
| See how far a follower is | `state` says for example "12 entries behind machine 1". A few are normal while orders come in |
| Install a new version of the program | one machine after the other, and the leader last. Wait until each one counts again |

Why the leader comes last: a machine does not confirm an event that it can't read, and an old version can't read what only a new one knows, for example an amend by the whole quantity (D87), a
trading halt (D88) or a disabled trader (D92). If the leader is new and both followers are old, such an event is not confirmed, and nothing after it is, until one of the followers has the
new version too. Its sender hears `not confirmed`. Nothing is lost, but the market stands still. If only one follower is old, the market goes on without it.

Two features need all three machines on the new version before the first trader uses them:

- **Cancel on disconnect** (D94). A machine with an older version keeps a trader's timer, but does not know what it is. As the leader it cancels nothing. As a follower it does not tell the leader whom
  it has heard from, so the leader can take a trader for gone who is connected to that follower. An old version has no address for the setting, so nobody can turn it on there.
- **Passwords** (D95). A machine with an older version keeps the lines, but if it leads and somebody signs out elsewhere there, the new line has no password in it.

### The leader is gone

1. Run `state`. Choose the machine with the newest entries.
2. Run `npm run cluster -- lead 2`. If it says that another machine has more, ask that one.
3. You do not have to know whether the old leader is dead, slow or cut off. It can't confirm anything any more, and it follows by itself when it is back.

If nothing helps, check whether two machines can reach each other. A single one can never lead, and that is right.

### A machine has burned, or its disk is damaged

It says why it does not start: `is damaged`, `events are missing`, `does not know any more what it has promised`.

1. If it was the leader, choose another one.
2. Copy its folder away if there is anything left. **Do not put an old copy back.** Such a machine has forgotten what it promised. It finds that out by itself as long as both others are there (D90), but an
   empty folder is always right, and an old copy never is.
3. Start it with an **empty** folder and its `cluster.json`. It gets everything by itself. Both others have to be there.
4. Wait until `state` says that it counts. Until then, no other machine may be lost.

### A machine is unsure

`state` says `unsure`, and which machine has not answered it. It has restarted, and can't know whether its folder is an old copy.

1. **The other machine is only off or cut off.** Bring it back. Everything then goes on by itself.
2. **It is gone for good**, and you know that nobody put an old copy into the folder of the one that waits. Run `npm run cluster -- trust <the one that waits>`. If both remaining machines have restarted, both
   need it. Then use `lead` as usual, and put an empty machine in the place of the one that is gone.
3. **It could be an old copy**, or you do not know. Do not use `trust`: confirmed orders could be lost, and nobody would notice. If the third machine never was off, empty this one and let it join. If you have
   nothing else, compare the logs of both (`npm run replay -- <copy>/log.ndjson`), and go on with the longer one, as in [Two machines have burned at once](#two-machines-have-burned-at-once).

The same helps if `lead` says that a machine `has less than another machine had when it started`, and the one that had more is gone for good.

### A machine is in quarantine

`state` says after which event it differs, and from whom. That does not tell which one is right.

1. Stop the market if you can, and copy all three folders.
2. Compare them: `npm run replay -- <copy>/log.ndjson` for all three. Two that agree are most likely right.
3. If the one in quarantine is wrong, replace it, as described above. If the leader is wrong, choose the third machine, and replace the old leader.
4. The state is only a result of the log. If the logs are the same and the states are not, it is a mistake in the program, or a computer that calculates wrongly.

### Two machines have burned at once

What only these two had is lost, and nobody can say what that was. If you want to go on with what the last one has:

1. Copy its folder.
2. Start two empty machines in place of the others.
3. Run `npm run cluster -- lead <the last one> --alone`. It refuses unless both others say that they are new.

### From a backup

All three machines are lost, and there is a copy of a folder. Remove `member.json` and `journal.ndjson` from it. What is left is an ordinary market, up to the last committed event of that time. Look
at it (`npm run replay`), and begin a new cluster with it (`init`, `--first`). Never bring a copy into a cluster that is still running.

### Things that are refused

- `npm run serve`, `recover` and `simulate` do not open the folder of a cluster machine, because what they write would be in one of three markets.
- `--first` works once. `--durability` can only be `per-event`. `--new-names-key` is not possible, because the key has to be the same everywhere.
- `init` does not write into a folder that already contains something.

## What it costs

- Every order waits for the way to a follower, for that follower's disk, and for the way back. The faster of the two followers decides.
- Every event is written twice on every machine: to the journal and to the log.
- It does not make the market faster, and it does not let it take more orders. To measure a single machine: `npm run bench:server`

## How it was tried

| Command | What it tries |
|---|---|
| `npm test` | every rule by itself, 250 seeds of the simulator, all orders of steps within very small bounds, and three machines with real connections |
| `npm run cluster:sim -- --seeds 10000` | the real protocol, journal, market and engine on simulated disks: power cuts, lost, late and duplicate messages, cut networks, full and damaged disks, burnt machines, old copies of a disk |
| `npm run cluster:sim -- --all` | every order of steps within small bounds, with the real code of the protocol |
| `npm run tla` | the protocol as a TLA+ model ([tla.md](tla.md)) |

It was also tried with real processes, by hand, on one Linux computer. Each had a network and a file system of its own (`ip netns`, `unshare`, a loop device), and was killed, frozen, cut off, given a full disk
or one that can't be written, burnt, and slowed down by its network. These three shared one computer and one real disk.

### On three separate virtual machines

This was done once, on 26 December 2026: three small Linux machines at Azure, each with a disk of its own, in one availability set, which spreads them over several physical servers. A trader on each of them
sent orders all the time, and sent an order again, with the same ref, until it was confirmed. A script played the operator.

| What was done | What was seen |
|---|---|
| The program of the leader was killed (`kill -9`) | the operator chose another leader, the market went on, and the old one came back as a follower |
| The leader was cut off from both others | the operator chose another leader, and the market went on with it. The old one still considered itself the leader, received new orders, and confirmed none of them. When the network was back, it dropped the entry that only it had, and followed |
| The whole machine of the leader was switched off from outside, without a shutdown | the operator chose another leader, and the market went on. The machine started again, had every entry from before, and counted again |
| One machine got an old copy of its data folder back, while another one was behind, and the only one with the newest orders was off | neither of the two could be made the leader, and nothing was confirmed. When the third one was back, it led, and the others got from it what they did not have |

At the end the three logs were the same, byte for byte, a replay gave the same state on each machine, and `npm run chain` found nothing wrong. Every order that had been confirmed to a trader was in the log, at the
place that the trader had been told, and none was there twice.

What this does **not** show:

- **All three were in one region**, and two of them shared a fault domain, which means a power supply and a network switch. Nothing is known about machines that are far apart, or about a region that fails.
- **No machine became the leader by itself.** The operator chose every new one, as intended (D84). The script asked at once, because it knew what was coming. A person needs longer, and the market stands still until
  then.
- **The network was cut inside a machine**, with firewall rules that dropped everything to and from the two others, except ssh. No cable was pulled and no switch failed.
- **The old disk was an old copy of the data folder**, not the image of a whole disk that somebody had put back.
- **Switching off a virtual machine is not pulling the plug** of a computer with its own disk. The disk of such a machine is a service of the cloud and goes on without it.
- **It took minutes**, with three traders and one fault at a time. It was not a long run, not a heavy load, and not real use.
- **Nothing repeats it.** It is not part of `npm test`, so it says something only about the program as it was that morning. The code for the connections between machines was changed later the same day (B54), and this run was not
  repeated.
