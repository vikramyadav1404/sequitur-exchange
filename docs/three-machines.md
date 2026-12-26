# Three machines: how the market would survive a fire

This is a design, and it is not built. The cluster that was built later came from it, and differs from it in two points: [cluster.md](cluster.md), D83 and D84.
The text below is as it was written at that time, so "today" means the code before that cluster existed.

The design answers one question: with one machine, the market is gone if the disk of that machine dies, so how could three machines keep it? There is a model of it
(`src/machines`, D61): a program that tries every order in which things can happen, within bounds. All rules and stories below come from that model.

1. [What it promises, and what it does not](#1-what-it-promises-and-what-it-does-not)
2. [The big picture](#2-the-big-picture)
3. [One order, from the click to "confirmed"](#3-one-order-from-the-click-to-confirmed)
4. [The details](#4-the-details)
5. [The rules, and what happens without them](#5-the-rules-and-what-happens-without-them)
6. [A guide for the operator](#6-a-guide-for-the-operator)
7. [What it costs](#7-what-it-costs)
8. [Many people](#8-many-people)
9. [What else is possible, and why not here](#9-what-else-is-possible-and-why-not-here)
10. [Before anybody relies on this](#10-before-anybody-relies-on-this)

The words, and what the [Raft paper](https://raft.github.io/raft.pdf) calls the same things:

| Here | Meaning | In Raft |
|---|---|---|
| main | the one machine that takes orders | leader |
| helper | copies the log of the main | follower |
| period | a number that grows with every change of the main; every line of the log carries the one in which it was written | term |
| confirmed | on the disks of two machines | committed |
| lock | a machine takes nothing from older periods any more | the vote, and the check of the term |
| operator | a person who changes the main | nobody: the machines elect a leader |

## 1. What it promises, and what it does not

With three machines, each with a disk of its own:

- **One machine can burn, together with its disk, at any moment.** No confirmed order is lost, none is confirmed twice, and
  nothing that others have seen changes. Then an empty machine takes its place, and when it has everything, the next one can
  burn.
- **While a helper is missing, the market goes on.** While the main is missing, it stands still until the operator has
  changed the main.

It does not promise anything about

- **two machines at once.** A confirmed order is on two disks for sure, not on three. If just these two burn, it is gone.
- **an order that is not confirmed.** It may be in the log or not. The trader's page asks again with the same ref, so it
  counts once (D59, D60).
- **a machine that has forgotten something**, for example because somebody has put an old copy of its folder back. The
  checksums of the log find damaged lines, not old ones. (What was built in the end finds that out by asking the two others:
  D90, [cluster.md](cluster.md#a-machine-that-has-started-again).)

Three processes on one laptop can show what happens when a process dies. They share the disk, the power and the network, so
they show nothing about a machine that burns.

## 2. The big picture

```
      traders (web pages)                        the operator (a person)
        |            ^                             |        |        |
      order      confirmed lines                  lock, who are you, begin
        v            |                             v        v        v
  +---------------------------+             every one of the three machines
  |           MAIN            |
  |  log, snapshots, engine   |
  +---------------------------+
     ^   |              ^   |
     |   v              |   v         "give me everything after line N"
  +----------+       +----------+     also says: lines 1 to N are on my disk
  |  HELPER  |       |  HELPER  |
  |  the same|       |  the same|
  +----------+       +----------+
```

- The **traders** send orders to the main and follow the confirmed lines of its log.
- The **main** gives every order its place in the log. Nobody else writes new lines.
- The **helpers** copy the log, line by line. Each of them can become the main.
- The **operator** decides which machine is the main. No machine decides that by itself.

## 3. One order, from the click to "confirmed"

1. The page chooses a ref, a number of its own for this order, and sends both to the main (D60).
2. The main looks for the ref in its whole log. If it is there, the order is an old one, and nothing new is written.
3. The main writes the order as the next line of its log, with the number of its period, and waits until the line is on its
   disk (D39).
4. A helper is already waiting with "give me everything after line N". It gets the new line at once.
5. The helper writes the line, waits until it is on its disk, and asks for everything after line N+1. With this question the
   main knows that the line is on a second disk: the line is confirmed.
6. Now the main applies the order to its engine, answers the trader, and shows the line to everybody who follows the log.

Why two disks are enough: whoever changes the main asks two machines. Of three machines, any two pairs have one in common. So
one of the two that are asked has the line. The rules in section 5 make sure that this is true at every moment, and that the
operator chooses the right one of the two.

## 4. The details

### The log

Every record gets one more field, `period`, next to `ref` (D59). A main begins its period with a record of its own, a command
that does nothing. A reader that does not know the field stops there and changes nothing, because the checksum is right: it
says that somebody newer has written the log. Versions from before D59 would cut the log at this place, so the market would
get a new folder again.

**The engine applies a line only when it is confirmed**, on every machine in the same order. So a line that is dropped has
never been applied, no snapshot has it, and no engine ever has to go back. Today `DurableExchange` applies an order as soon as
it is on its own disk; this has to change.

### The disk of every machine

- The log and the snapshots, as today. A snapshot has only confirmed lines in it.
- The key of the names. Without it the tokens of the traders would not be good any more after a change of the main (D58). A new
  machine gets it together with the log.
- A small file with two things: an id, which the machine makes when its folder is empty, and the newest period that it has
  seen. It is written like a snapshot: a temporary file, fsync, rename, fsync of the directory (D40).

Not on the disk: whether it is the main, and what others have told it. After a restart every machine is a helper, whatever it
was before.

### The call of a helper

Today a web page asks `GET /api/log?after=N` and gets everything after line N; if there is nothing, the answer comes with the
next line (D58). A helper would use the same call and add its id, the newest period that it has seen, and the period of its
line N.

- If the main's line N is from the same period, both logs are the same up to line N. In one period only one machine writes new
  lines, and nobody copies a line without the ones before it.
- If it is from another period, the helper has lines that the main does not have. It asks from an earlier line, until they
  agree, drops what it has beyond that, and copies.
- The answer repeats N and the period of line N. The helper uses it only if its log still ends there.
- The answer says up to which line the log is confirmed.

A web page uses the same call but keeps nothing on a disk. So only calls with the id of a machine confirm anything.

### The calls of the operator

The operator has a small program that sends these calls and shows the answers. It decides nothing.

- **`lock P`**: from now on take nothing from periods before P. The machine writes P to its disk, stops being the main if it
  was, and answers with its id, the number of its lines, and the period of the last one.
- **`who are you`**: the machine answers with its id, the newest period that it has seen, and if it is the main.
- **`begin P`**: you are the main of period P. The machine writes its first line and starts to answer the helpers.
- **`new market`**: only for the very first start, see below.

A change of the main is: `lock P` to one machine, `lock P` to a second one, `who are you` to the first one, and `begin P` to
the one of them whose last line is from the newer period. If that is equal, to the one with more lines. If that is
equal too, to either of the two.

The machines ask each other `who are you` as well. A machine without a main does it from time to time, until one of the others
is the main of a period that is not older than its own. A main to which no helper comes any more does it too, so an old main
finds out that it is old. An empty machine asks both others and copies from the main of the newest period.

All these calls, and the ones of the helpers, need a secret, as the operator's link does today. Without it anybody could stop
the market, or say "I have it" for a disk that does not exist.

### What a machine does with each call

p is the newest period that the machine has seen.

| Call | The main of p | A helper, or a machine that is locked for p | An empty machine |
|---|---|---|---|
| an order | writes it down; answers when it is confirmed | refuses, and names the main if it knows it | refuses |
| "after line N" from a helper that has seen a newer period | refuses | refuses | refuses |
| "after line N" from another helper | answers | refuses | refuses |
| lines from the main of an older period | refuses | refuses | refuses |
| lines from the main of p or a newer period | becomes its helper and takes them; there is no second main of p | takes them, if its log still ends where it did | takes only a whole log, from the main of the newest period |
| `lock P`, and P is newer than p | stops being the main, writes P to its disk, answers | writes P to its disk, answers | refuses |
| `lock P`, and P is not newer than p | refuses, and names p | refuses, and names p | refuses |
| `who are you` | its id, p, and that it is the main | its id and p | its new id |
| `begin P`, and P is p | says that it is the main already | becomes the main | refuses |
| `begin P`, and P is not p | refuses | refuses | refuses |

### The first start

The operator calls `new market` on one of three empty machines. It becomes the main of period 1. The other two join it, and
when both have the first line, the market opens. The model begins at this point.

## 5. The rules, and what happens without them

`npm run machines` tries everything that can happen, first with all rules and then without each single one. With all of them
no promise breaks within its bounds. That is not a proof, and D61 says what the model leaves out. Without a rule, whichever it
is, a promise breaks, and the model tells the shortest story. A story can be read again with
`npm run machines -- --skip <rule>`.

### When is a line confirmed?

#### `disk`: a machine writes to its disk before it answers

What a machine says counts only if it still knows it after a power cut. That goes for lines and for locks.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. machine 2 copies from machine 1 (main of period 1) up to line 2 and says so
 3. machine 1 (main of period 1) confirms up to line 2: a second machine has said that it has that
 4. machine 1 loses its power and starts again; what was only in its memory is gone
 5. the operator begins a change to period 2 and locks machine 1
 6. the operator locks machine 3 for period 2, too
 7. the operator asks machine 1 again: it is still the same machine
 8. the operator tells machine 1 to begin period 2: it is the main now, and writes its first line as line 2
=> order 1 was confirmed as line 2, but machine 1 (main of period 2) does not have it there
```

#### `own`: a main confirms nothing before a line of its own period is on two disks

The least obvious one. A line from an older period can be on two disks and still be dropped later, because the third machine
may have a last line from a newer period, and that one wins (rule `newest`). Only a line from the main's own period protects
everything before it. That is why a main begins with a line of its own: so it does not have to wait for the next order. Raft
has the same rule (section 5.4.2 of the paper).

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. the operator begins a change to period 2 and locks machine 2
 3. the operator locks machine 3 for period 2, too
 4. the operator asks machine 2 again: it is still the same machine
 5. the operator tells machine 2 to begin period 2: it is the main now, and writes its first line as line 2
 6. the operator begins a change to period 3 and locks machine 1
 7. the operator locks machine 3 for period 3, too
 8. the operator asks machine 1 again: it is still the same machine
 9. the operator tells machine 1 to begin period 3: it is the main now, and writes its first line as line 3
10. machine 3 copies from machine 1 (main of period 3) up to line 2 and says so
11. machine 1 (main of period 3) confirms up to line 2: a second machine has said that it has that
12. the operator begins a change to period 4 and locks machine 2
13. the operator locks machine 3 for period 4, too
14. the operator asks machine 2 again: it is still the same machine
15. the operator tells machine 2 to begin period 4: it is the main now, and writes its first line as line 3
=> order 1 was confirmed as line 2, but machine 2 (main of period 4) does not have it there
```

#### `shown`: nobody else sees an order before it is confirmed

What is not confirmed can still be dropped. Whoever has seen it has seen something that never happened.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. the operator begins a change to period 2 and locks machine 2
 3. the operator locks machine 3 for period 2, too
 4. the operator asks machine 2 again: it is still the same machine
 5. the operator tells machine 2 to begin period 2: it is the main now, and writes its first line as line 2
=> others have seen order 1 in line 2, and now the first line of period 2 is there
```

### Changing the main

#### `higher`: a machine can be locked only for a newer period than every one that it has seen

Two operators who do not know of each other can take the same number. Each of them needs two machines, so one machine is
asked by both. It has to say no to the second one.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. the operator begins a change to period 2 and locks machine 1
 3. the operator locks machine 2 for period 2, too
 4. the operator asks machine 1 again: it is still the same machine
 5. the operator tells machine 1 to begin period 2: it is the main now, and writes its first line as line 3
 6. the operator begins a change to period 2 and locks machine 2
 7. machine 2 copies from machine 1 (main of period 2) up to line 3 and says so
 8. machine 1 (main of period 2) confirms up to line 3: a second machine has said that it has that
 9. the operator locks machine 3 for period 2, too
10. the operator asks machine 2 again: it is still the same machine
11. the operator tells machine 3 to begin period 2: it is the main now, and writes its first line as line 2
12. machine 1 copies from machine 3 (main of period 2) up to line 2, drops what it had from line 2 on, and says so
13. machine 3 (main of period 2) confirms up to line 2: a second machine has said that it has that
=> line 2 was confirmed as order 1, and now as the first line of period 2
```

#### `lock`: a locked machine refuses everything from older periods

An old main does not know that it is old. Maybe it was only cut off for a while. So the others have to refuse it.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. the operator begins a change to period 2 and locks machine 2
 3. machine 2 copies from machine 1 (main of period 1) up to line 2 and says so
 4. machine 1 (main of period 1) confirms up to line 2: a second machine has said that it has that
 5. the operator locks machine 3 for period 2, too
 6. the operator asks machine 2 again: it is still the same machine
 7. the operator tells machine 3 to begin period 2: it is the main now, and writes its first line as line 2
=> order 1 was confirmed as line 2, but machine 3 (main of period 2) does not have it there
```

#### `first`: the operator locks two machines first, and compares their logs after that

What a machine says before it is locked can be out of date a moment later.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. the operator begins a change to period 2 and looks at the log of machine 2
 3. machine 2 copies from machine 1 (main of period 1) up to line 2 and says so
 4. machine 1 (main of period 1) confirms up to line 2: a second machine has said that it has that
 5. the operator looks at the log of machine 3, too
 6. the operator locks machine 2 for period 2
 7. the operator locks machine 3 for period 2
 8. the operator asks machine 2 again: it is still the same machine
 9. the operator tells machine 3 to begin period 2: it is the main now, and writes its first line as line 2
=> order 1 was confirmed as line 2, but machine 3 (main of period 2) does not have it there
```

#### `again`: after the second lock the operator asks the first machine again; if it has been replaced, he starts over

If the first machine burns before the second one is locked, its lock is gone with it. The new machine in its place has another
id. So the id shows if the lock still holds.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. the operator begins a change to period 2 and locks machine 2
 3. machine 2 burns, together with its disk
 4. an empty machine takes the place of machine 2
 5. the new machine 2 asks both others for their period, and copies everything from machine 1 (main of period 1) and says so
 6. machine 1 (main of period 1) confirms up to line 2: a second machine has said that it has that
 7. the operator locks machine 3 for period 2, too
 8. the operator tells machine 3 to begin period 2: it is the main now, and writes its first line as line 2
=> order 1 was confirmed as line 2, but machine 3 (main of period 2) does not have it there
```

#### `newest`: the new main is the one of the two whose last line is from the newer period; more lines count only if that is equal

An old main can have written many lines that nobody has confirmed. So a longer log is not a better one. Raft compares logs in
the same way (section 5.4.1 of the paper).

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. the operator begins a change to period 2 and locks machine 2
 3. the operator locks machine 3 for period 2, too
 4. the operator asks machine 2 again: it is still the same machine
 5. the operator tells machine 2 to begin period 2: it is the main now, and writes its first line as line 2
 6. machine 3 copies from machine 2 (main of period 2) up to line 2 and says so
 7. machine 2 (main of period 2) confirms up to line 2: a second machine has said that it has that
 8. the operator begins a change to period 3 and locks machine 1
 9. the operator locks machine 2 for period 3, too
10. the operator asks machine 1 again: it is still the same machine
11. the operator tells machine 1 to begin period 3: it is the main now, and writes its first line as line 3
=> the first line of period 2 was confirmed as line 2, but machine 1 (main of period 3) does not have it there
```

#### `one`: only one machine is ever told to begin a period; if it does not answer, it is told again, and never another one

If no answer comes to `begin`, the machine may have begun all the same. To tell the other one then is what a person would do
first, and it makes two mains with the same number. In Raft a server votes for one candidate in a term, so a term never has
two leaders (section 5.2 of the paper).

```
 1. the operator begins a change to period 2 and locks machine 1
 2. the operator locks machine 2 for period 2, too
 3. the operator asks machine 1 again: it is still the same machine
 4. the operator tells machine 1 to begin period 2: it is the main now, and writes its first line as line 2
 5. order 1 comes to machine 1 (main of period 2), which writes it down as line 3
 6. machine 2 copies from machine 1 (main of period 2) up to line 2 and says so
 7. machine 3 copies from machine 1 (main of period 2) up to line 3 and says so
 8. machine 1 (main of period 2) confirms up to line 3: a second machine has said that it has that
 9. the operator tells machine 2 to begin period 2: it is the main now, and writes its first line as line 3
10. machine 1 copies from machine 2 (main of period 2) up to line 3, drops what it had from line 3 on, and says so
11. machine 2 (main of period 2) confirms up to line 3: a second machine has said that it has that
=> line 3 was confirmed as order 1, and now as the first line of period 2
```

### Copying, and a new machine

#### `late`: a late answer is used only if the helper's log still ends where it did when it asked

One answer can overtake another one. An older answer has fewer lines, and the helper has already said that it has more.

```
 1. machine 1 (main of period 1) sends machine 2 its log up to line 1, but the message is slow
 2. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 3. machine 2 copies from machine 1 (main of period 1) up to line 2 and says so
 4. machine 1 (main of period 1) confirms up to line 2: a second machine has said that it has that
 5. the slow message from machine 1 arrives: machine 2 takes what is in it up to line 1, drops what it had from line 2 on, and says so
 6. the operator begins a change to period 2 and locks machine 2
 7. the operator locks machine 3 for period 2, too
 8. the operator asks machine 2 again: it is still the same machine
 9. the operator tells machine 2 to begin period 2: it is the main now, and writes its first line as line 2
=> order 1 was confirmed as line 2, but machine 2 (main of period 2) does not have it there
```

#### `empty`: an empty new machine does not count before it has a whole log

A new machine has no lines and knows of no lock. If it counted, the operator could ask it and a machine that is behind, and
nobody would tell him of the line that both do not have.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. machine 2 copies from machine 1 (main of period 1) up to line 2 and says so
 3. machine 1 (main of period 1) confirms up to line 2: a second machine has said that it has that
 4. machine 1 burns, together with its disk
 5. an empty machine takes the place of machine 1
 6. the operator begins a change to period 2 and locks machine 1
 7. the operator locks machine 3 for period 2, too
 8. the operator asks machine 1 again: it is still the same machine
 9. the operator tells machine 3 to begin period 2: it is the main now, and writes its first line as line 2
=> order 1 was confirmed as line 2, but machine 3 (main of period 2) does not have it there
```

#### `both`: a new machine asks both others for their period, and takes the log of the main of the newest one

An old main that was cut off still answers. If the new machine copied from it, it would say "I have it" to a main that the
others have already left.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. the operator begins a change to period 2 and locks machine 2
 3. the operator locks machine 3 for period 2, too
 4. machine 3 burns, together with its disk
 5. an empty machine takes the place of machine 3
 6. the new machine 3 copies everything from machine 1 (main of period 1) and says so
 7. machine 1 (main of period 1) confirms up to line 2: a second machine has said that it has that
 8. the operator asks machine 2 again: it is still the same machine
 9. the operator tells machine 2 to begin period 2: it is the main now, and writes its first line as line 2
=> order 1 was confirmed as line 2, but machine 2 (main of period 2) does not have it there
```

### An order that comes twice

#### `number`: the number of an order is looked up in the whole log, also in lines that are not confirmed yet

A page that got no answer sends its order again. If the first one is in the log and only not confirmed yet, a look at the
confirmed lines does not find it.

```
 1. order 1 comes to machine 1 (main of period 1), which writes it down as line 2
 2. order 1 comes again to machine 1 (main of period 1), which writes it down as line 3
 3. machine 2 copies from machine 1 (main of period 1) up to line 3 and says so
 4. machine 1 (main of period 1) confirms up to line 3: a second machine has said that it has that
=> order 1 is confirmed twice
```

## 6. A guide for the operator

Three things that are always true:

- **A new number for every change**, higher than all that any machine names. Numbers cost nothing.
- **Whatever you do with these calls, in whatever order, no confirmed order gets lost**, as long as you keep to the rules
  above. If you are not sure how far you got, start over with a higher number.
- **It is done when the new main says that its first line is confirmed.** Before that, nothing is.

### The main does not answer

- **What you see**: no answer from the main. The web pages say that the connection is lost, and orders are "not confirmed".
- **What you do**: `lock P` to both helpers, `who are you` to the first one, `begin P` to the better one. You do not have to know
  whether the old main is dead, slow or cut off. If it is alive, it can't confirm anything any more, because both others
  refuse it.
- **If you do nothing**: the market stands still, and nothing is lost.

If you only want to stop the main for an hour, the calls are the same, and one of the two machines can be the main itself.

### A machine has burned

- **It was the main**: change the main first, as above. A new machine can join only if there is a main.
- **It was a helper**: no change is needed.
- **What you do**: put an empty machine in its place. It asks the two others, copies everything by itself, and waits
  if one of them does not answer.
- **It is done** when the new machine has as many lines as the main.
- **If you do nothing**: the market goes on, but until a new machine has everything, a second fire can take confirmed orders
  with it.

### The network is cut

- **The main can't reach the helpers**: for the traders that is the same as a dead main, so change the main.
- **One helper is cut off**: nothing to do. When it is back, it copies what it does not have.
- **You can reach only one machine yourself**: then there is nothing that you can do. A change needs two.
- **When the network is back**, an old main finds out that there is a newer period, drops what the new main does not have, and
  copies the rest. Nobody has to help it.

### `begin` gets no answer

- **What you do**: the same call again, to the same machine, with the same number. If it stays silent, start over with a
  higher number. Never send `begin` with this number to the other machine (rule `one`).

### Your own computer dies in the middle

- **What you see**: machines that are locked for a number, and maybe no main.
- **What you do**: start over from another computer, with a higher number. Never go on with a change that you only remember.
- **If you do nothing**: once two machines are locked, nothing is confirmed until the change is done.

### Two operators at once

- **What you see**: a machine refuses `lock` and names a period that you do not know.
- **What you do**: stop and call the other operator. One of you starts over with a higher number.
- **If both go on**: no confirmed order is lost, but you can keep interrupting each other, and meanwhile the market stands
  still.

### Never do this

- Never start a machine with an old copy of its folder, for example from a backup. It has forgotten what it has said since
  then, which is the same as leaving out the rule `disk`. Empty the folder: then it joins like a new machine.
- Never call `new market` if there is a market. The machine would begin a second one, with a log of its own.

## 7. What it costs

- **Every order waits longer**: for the way to a helper, for the helper's disk, and for the way back. The faster one of the two
  helpers is enough. Many orders can travel together.
- **The market stands still while there is no main**, and that is until a person has noticed it and changed the main.
- **Three machines have to be paid and looked after**, and they are only worth it if they do not share a room, a power line or
  an account that can be blocked.
- **More code can be wrong.** The rules above are the easy part to check.

## 8. Many people

Not built either, and not measured.

- **What probably gets slow first today**: every event wakes every client that waits, and each one gets an answer of its own (D58). So
  the work grows with the number of clients times the number of events. And a new client replays the whole log.
- **Relays** would take this work off the main. A relay is a client that has clients: it follows the confirmed lines with the
  same call, and answers the same call. The lines go through unchanged, with their checksums, and the pages replay them as they
  do now. A relay confirms nothing, so it needs none of the rules above. Orders still go to the main.
- **One main per stock.** A market with many stocks could have one log for each of them, and each of three machines could be
  the main of some and a helper of others. What goes across stocks, for example one risk limit for all positions of a trader,
  would need a design of its own.

## 9. What else is possible, and why not here

- **The machines choose the main themselves.** In Raft a follower that hears nothing from the leader for a while becomes a
  candidate, and the votes of a majority make it the leader (section 5.2 of the paper). Then nobody has to be awake. It needs
  more than the rules above: time limits, votes, and an answer to what happens if two machines try at the same moment. The
  rules above would stay. Here a person decides, so that every step can be followed.
- **Wait for all three machines.** Then every confirmed order is on every disk, but one machine that is off stops the market.
- **Answer first, copy later.** Then no order waits for the network, and what was confirmed can be lost together with the main.
  PostgreSQL's streaming replication works like this by default, and
  [its documentation](https://www.postgresql.org/docs/18/warm-standby.html) says what can be lost and how a commit can wait for
  a standby.
- **A person changes the main** in other systems too: PostgreSQL does not notice by itself that its main server has failed,
  and has [a command](https://www.postgresql.org/docs/17/warm-standby-failover.html) that makes a standby the new one.
- **A ready-made library**, for example [the Raft library of etcd](https://github.com/etcd-io/raft). It has the algorithm and
  leaves the network and the disk to its users. A market that people depend on should use something that many others use, and
  not rules of its own. Here the rules are written down to understand them.

## 10. Before anybody relies on this

To build:

- the period in the log, in both readers (TypeScript and OCaml), and the first line of a main;
- an engine that applies only confirmed lines;
- the file with the id and the period, the calls, and the program of the operator;
- a web page that finds the new main.

To try and to measure:

- the simulator of D48 with three machines: the real code, seeded, with power cuts, slow and lost messages and burnt disks, and
  the three promises checked after every step. The model checks the rules, not the code;
- three real machines: pull the plug, cut the network, take a disk away;
- how long an order waits for the second disk, and how long the market stands still in a change of the main;
- the guide above, followed by somebody who did not write it.

This list belongs to the design. [cluster.md](cluster.md#how-it-was-tried) says what has been tried since then with the program that was built in the end, including a run on
three separate virtual machines, and what has not.
