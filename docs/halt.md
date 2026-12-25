# Stopping a market: the halt, cancelling all orders at once, putting a trader out, and whoever is gone

For the operator of a server (`npm run serve`), and for a trader who wants all of his orders out of the market now. The decisions with their reasons are D88, D89, D92 and D94 in
[DECISIONS.md](../DECISIONS.md), the rules with their tests are H1 to H81 and N100 to N112 in [SPEC.md](../SPEC.md).

## The commands

| Command | Who | What it does |
|---|---|---|
| `{"type":"Halt"}` | the operator | nothing trades any more, and no order is taken or changed |
| `{"type":"Resume"}` | the operator | the market goes on in the phase in which it is |
| `{"type":"CancelAll"}` | every trader | cancels all open orders of whoever sends it |
| `{"type":"OperatorCancel","participant":"T-7K2M9QX4"}` | the operator | cancels all open orders of this trader. It is his pseudonym, as in the log (D91); with a name the answer says which one it is |
| `{"type":"OperatorCancel","everybody":true}` | the operator | cancels all open orders of the market |
| `{"type":"Disable","participant":"T-7K2M9QX4"}` | the operator | cancels all open orders of this trader, and takes no new one from him any more |
| `{"type":"Enable","participant":"T-7K2M9QX4"}` | the operator | he may trade again. His old orders do not come back |

A trade that has taken place stays, and so do the positions and everything that is in the log. Of an order that is partly filled only the rest is cancelled.

Which orders a cancel is about, in each phase:

| | Pre-open, Continuous, Closed | Auction, order input | Auction, no cancel and random close |
|---|---|---|---|
| `CancelAll` | all orders of its sender in the book | his limit orders, and his at-auction orders that wait for the end | none: he can't cancel anything there |
| `OperatorCancel` with a participant, `Disable` | all orders of this one in the book | his limit orders and his at-auction orders | the same |
| `OperatorCancel` with `everybody` | all orders in the book | all limit orders and all at-auction orders | the same |

It makes no difference if an order came before the auction or during it. A cancel is about what is open at its place in the log, and not about what its sender saw: an order that got in just before it is
cancelled, too, and one that comes after it stays.

On the page the operator has a panel "Stop trading" for this, in sight as soon as he has signed in (open it with the second link that the server prints at its start), and everybody has a button for
his own orders below their list.
Whoever has a page open sees at once that the market is halted.

## In an emergency

**Something is wrong with the market.** Halt it first: that is one click, it hurts nobody, and it can be taken back. Then there is time to look. The orders stay where they are, and their owners can
cancel them. If they all have to go: "Cancel all orders of everybody". Change what has to be changed (the limits, the phase), and then "Resume trading".

**One trader's program runs wild.** Disable him: on the page "Disable" in the panel "Stop trading", or with a script. It is one command. His orders are gone, whatever he goes on sending is refused, and the others go on.

```bash
curl -s "$URL/api/names" -H "x-operator: $KEY"
curl -s "$URL/api/orders" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -H "x-operator: $KEY" -d '{"type":"Disable","participant":"'"$WHO"'","ref":"out-'$NOW'"}'
```

The first one says whose pseudonym is whose; put the one that you want into `WHO`. `Enable` lets him in again. He can still sign in and see the market, and his position stays as it is.

**Somebody else has a trader's token.** Disable the trader, so that nothing more can come from him, and take his tokens back. A password that he had is gone with them. Then the answer has a new token for him. Whoever gets that is this trader from then on,
so hand it over in a way that you trust, and then enable him.

```bash
curl -s "$URL/api/revoke" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -H "x-operator: $KEY" -d '{"name":"'"$WHO"'"}'
```

**A closing auction must not take place.** Halt the market, cancel all orders of everybody, and then close the auction. Nothing trades, and because of the halt nobody can get in between two of the three
steps. If you end the halt first, the auction goes on: a random close that has been waiting comes with the next event.

**The server does not answer at all**, for example because somebody has taken all connections of your network. Stop the program itself, with Ctrl+C on its machine: nothing trades while it is not
running, nothing that was confirmed gets lost, and at the next start the market is as it was. It is not halted then, so send the halt as soon as it runs. With three machines it is the leader that
has to be stopped.

## What is allowed in a halted market

A halt only takes something away. What the phase does not allow is not allowed in a halt either.

| Phase | New orders, amends | Cancel, `CancelAll` | `OperatorCancel`, limits, `Halt`, `Resume` | Next phase |
|---|---|---|---|---|
| Pre-open, Continuous, Closed | no: "market halted" | yes | yes | yes |
| Auction, order input | no: "market halted" | yes | yes | yes, but it can't be closed if that would trade |
| Auction, no cancel and random close | no: "market halted" | no: "wrong phase" | yes | the same |

The market stays halted when its phase changes, when the server is started again, and when another machine of a cluster begins to lead. Only `Resume` ends it.

A halt is about orders and nothing else: everybody can sign in and read, and the operator can take back tokens, disable and enable traders, and choose another leader as always.

## With a script

The calls are the ones for orders, `POST /api/orders`. The operator needs a name like everybody, and his key in `x-operator`. The key is behind `#operator=` in the link that the server prints, or the
one that you have given it (`SEQUITUR_OPERATOR_KEY`). It does not matter which name it is, so this takes a new one each time. (With `--accounts password` or `operator` the first call needs `-H "x-operator: $KEY"`, too.)

```bash
URL=http://localhost:8080
NOW=$(date +%s)
TOKEN=$(curl -s "$URL/api/join" -H "content-type: application/json" -d '{"name":"op-'$NOW'"}' | sed 's/.*"token":"\([^"]*\)".*/\1/')
curl -s "$URL/api/orders" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -H "x-operator: $KEY" -d '{"type":"Halt","ref":"halt-'$NOW'"}'
curl -s "$URL/api/orders" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -H "x-operator: $KEY" -d '{"type":"OperatorCancel","everybody":true,"ref":"cancel-'$NOW'"}'
curl -s "$URL/api/status"
```

**A new `ref` for every new command.** With one that you have used before, the server takes the command for the old one: nothing happens, and the answer is the one of that time, also if the market is not
halted any more. What is true now is in the status, and that is why it comes last. All operators have their refs together: the same command with the same `ref` from two of them counts once, and
another command with it is refused.

A reply to one of these commands has the engine's answer in it, so nobody needs a copy of the market to read it:

```json
{"seq":128,"answer":[{"type":"Cancelled","orderId":7,"remainingQty":5},{"type":"Cancelled","orderId":3,"remainingQty":2},{"type":"AllCancelled","orders":2}],"lines":[],"last":128,"online":3}
```

| In `answer` | It means |
|---|---|
| `Halted`, `since` | the market is halted since this event. It is an earlier one than `seq` if it was halted already |
| `Resumed`, `since` | the market goes on. `since` is the event that had halted it, or null if it was not halted |
| `Cancelled`, `orderId`, `remainingQty` | this order is gone, and so much of it was left |
| `AllCancelled`, `orders` | the end of the list: so many orders. 0 means that there were none |
| `Disabled`, `since` | this trader is disabled since this event. It is an earlier one than `seq` if he was disabled already. Behind it is the list of his cancelled orders |
| `Enabled`, `since` | he may trade again. `since` is the event that had disabled him, or null if he was not disabled |
| `CancelAllRejected` | a trader wanted to cancel all of his orders where the phase allows no cancels. All of them are still there |

`GET /api/status` says to everybody in which `phase` the market is, and `halted`: the event since which it is halted, or null. For a market whose server does not run, `npm run recover -- data/market`
says it, and who is disabled, and for any log `npm run replay -- <log>`.

**No answer?** Send the same command again, this time with the same `ref`. It counts once, and the answer is the one of the first time. That is also true after a restart of the server, but then `answer` can be
missing: it is only worked out again for what came after the last snapshot, and an ordinary stop writes one. Without an `answer` the command counts all the same.

Without a `ref` a second one is a new command: it also cancels what has come in since the first one. With 10,000 orders or more `answer` has only the last line, with their number.

| Status | What to do |
|---|---|
| 200 | it is in the log and on the disk, and it counts |
| 400 | the command is wrong, for example a name that nobody has. Nothing has happened; `error` says what it is |
| 401 | the token is older than an hour: `POST /api/join` with the name and the old token gives a new one, for 30 days. If it was taken back, only the operator can give a new one |
| 403 | the key is missing or wrong, or these are the orders of somebody else; with `why` "disabled": the operator has disabled whoever sends this |
| 429 | only for a trader's `CancelAll`: 3 at once, then one every 2 seconds, and 50 a second for all traders together. For the operator there is no limit |
| 503 "not confirmed", "no leader" | only in a cluster: see below |

## If your connection is lost

Your orders stay in the market when you go away, your program crashes or your line is dead. If you don't want that, ask for a timer: when the server has heard nothing from you for so many seconds, it cancels all of your orders, as if
you had sent `CancelAll` yourself. **It is off until you ask for it.** On the page it is the box under "Your open orders", with 60 seconds. With a script, after `TOKEN` from above:

```bash
curl -s "$URL/api/alive" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -d '{"cancelAfter":60}'
curl -s "$URL/api/alive" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -d '{}'
curl -s "$URL/api/alive" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -d '{"cancelAfter":0}'
```

The first one turns it on, with 10 to 600 seconds. The second one only says "I am here", and the answer says what is set. The third one turns it off.

- **Every request with your token says that you are here**: an order, a question for the log, or the second call above. All of your windows and programs count together, and they share one timer, so the last one that sets it
  is right. A question for the log can wait up to 25 seconds for its answer, so with less than about 40 seconds your program has to call `/api/alive` in between. Send it at least three times in the time that you have chosen: one of them may get lost.
- **It is for orders that you have now and for later ones**, until you turn it off. After a cancel it stays on. You can come back and trade at any time.
- **Closing the page and signing out are the same as being gone**: the orders are cancelled when the time is over, and not at once. If you want them out now, cancel them.
- **A computer or a phone that sleeps is gone, too.** Browsers stop pages in the background sooner or later, above all on a phone. If your orders have to stay then, leave the box empty.
- **Where nobody can cancel, the timer can't either.** In the last part of an auction your orders stay (see the table above) and take part in it. What is left is cancelled as soon as the phase allows it. In a halt cancels are allowed.
- **It is in the log**: a `CancelAll` with your pseudonym and a `ref` that begins with `disconnected-`. So everybody who can read the log can see that you were gone. That the timer is set is only in `names.key`.

**It is the best that the server can do, and no promise.** The orders go a few seconds after your time is over, and not at the same moment. As long as the server does not run nobody cancels anything, and nothing trades
either. After a start, and after a change of the leader, everybody has his whole time again, because the one who counts can't know whom the one before has heard. If your line to the server is dead your orders
can trade until the time is over. And if nothing was heard from many traders at once, the limit for all commands together holds here, too, so it takes a little longer.

The operator sees in the [metrics](monitoring.md) how many timers are set and how often one has fired. He can't set one for somebody else. If he takes back the tokens of a trader, nothing more is heard from
this one, so with a timer his orders go, too.

## What have the operators done?

Everything that an operator does to the market is an event, so it is in the log for good, with its place, its time (`ts`, milliseconds since 1970) and its `ref`:

```bash
grep -E '"type":"(Halt|Resume|OperatorCancel|Disable|Enable|ConfigSet|PhaseChange)"' data/market/log.ndjson
```

A request that was refused is not there, because it has done nothing. What a cancel has done follows from the events before it: `npm run feed -- <log> --level 3` shows for every event which orders it has
taken out of the book.

All operators have the same key, so the log can't say which of them it was. Whoever sends commands with a script can put his name into the `ref`, for example `vikram-halt-17`. That is a note, and not a
proof. Taking back tokens is not a command to the market: it is in `names.key`, without a time.

## On three machines

Any machine takes the command and hands it to the leader. It counts when it is confirmed, which means on two disks, and then it is on all machines at the same place among the orders: whatever came before
it has counted, and nothing that comes after it gets in. "Not confirmed" says that nobody knows yet: send it again with the same `ref`. "No leader" says that no machine leads. Then no order is
confirmed either, so nothing trades until you have chosen one ([cluster.md](cluster.md)).

The timer for whoever is gone is on all three machines, and only the leader counts. The others tell it once a second whom they have heard, and it waits two seconds longer than you have said, so that it hears of you in time. A
leader that can't reach any other machine cancels nothing: it could not confirm it.

A machine can be behind the others, for example right after its start. It waits up to two seconds, so that the reply has the `answer` in it. If it is still behind then, the reply has only the `seq`: the
command is confirmed and counts, but this machine has not heard of it yet. Its status is as old as it is itself, and `last` says how old: as long as `last` is below that `seq`, `halted` is not about your
command. Ask again, or ask the leader.

## What it does not do

- It does not cancel anything when a trader's connection ends, unless he has [asked for it](#if-your-connection-is-lost). A phone that sleeps for a minute is no reason to lose one's orders.
- It does not halt the market by itself when prices jump, and it does not end a halt by itself. The engine has no clock.
- It does not take back trades.
- It does not say which operator it was: they all have the same key.
