# Stopping a market

Halts, mass cancels, disabling a trader, and cancel on disconnect.

This guide is for the operator of a server (`npm run serve`), and for a trader who wants all of their orders out of the market now. The decisions and
their reasons are D88, D89, D92 and D94 in [DECISIONS.md](../DECISIONS.md). The rules and their tests are H1 to H81 and N100 to N112 in
[SPEC.md](../SPEC.md).

## The commands

| Command | Who | What it does |
|---|---|---|
| `{"type":"Halt"}` | the operator | nothing trades any more, and no order is accepted or changed |
| `{"type":"Resume"}` | the operator | the market goes on in its current phase |
| `{"type":"CancelAll"}` | every trader | cancels all open orders of whoever sends it |
| `{"type":"OperatorCancel","participant":"T-7K2M9QX4"}` | the operator | cancels all open orders of this trader. The participant is the trader's pseudonym, as in the log (D91). If you send a name, the answer says which pseudonym it has |
| `{"type":"OperatorCancel","everybody":true}` | the operator | cancels all open orders of the market |
| `{"type":"Disable","participant":"T-7K2M9QX4"}` | the operator | cancels all open orders of this trader, and refuses new ones |
| `{"type":"Enable","participant":"T-7K2M9QX4"}` | the operator | the trader may trade again. Their old orders do not come back |

A trade that has taken place stays, and so do the positions and everything in the log. If an order is partly filled, only the rest is cancelled.

Which orders a cancel covers depends on the phase:

| | Pre-open, Continuous, Closed | Auction, order input | Auction, no cancel and random close |
|---|---|---|---|
| `CancelAll` | all of the sender's orders in the book | the sender's limit orders, and their at-auction orders that wait for the end | none: a trader can't cancel anything there |
| `OperatorCancel` with a participant, `Disable` | all of this trader's orders in the book | this trader's limit orders and at-auction orders | the same |
| `OperatorCancel` with `everybody` | all orders in the book | all limit orders and all at-auction orders | the same |

It makes no difference whether an order came before the auction or during it. A cancel is about what is open at its place in the log, not about what
its sender saw: an order that got in just before it is cancelled too, and one that comes after it stays.

On the page, the operator has a panel called "Stop trading", which is visible as soon as they have signed in through the second link that the server
prints at its start. Every trader has a button for their own orders, below the list of them. Whoever has a page open sees at once that the market
is halted.

## In an emergency

**Something is wrong with the market.** Halt it first. That is one click, it harms nobody, and it can be undone. Then there is time to look. The orders
stay where they are, and their owners can cancel them. If they all have to go, the same panel cancels all orders of everybody. Change what has to be
changed (the limits, the phase), and then choose "Resume trading".

**One trader's program is out of control.** Disable the trader: on the page with "Disable" in the panel "Stop trading", or with a script. It is one
command. The trader's orders are gone, whatever they go on sending is refused, and everybody else can keep trading.

```bash
curl -s "$URL/api/names" -H "x-operator: $KEY"
curl -s "$URL/api/orders" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -H "x-operator: $KEY" -d '{"type":"Disable","participant":"'"$WHO"'","ref":"out-'$NOW'"}'
```

The first command shows which pseudonym belongs to which name. Put the one you want into `WHO`. `Enable` lets the trader in again. A disabled trader can
still sign in and see the market, and their position stays as it is.

**Somebody else has a trader's token.** Disable the trader, so that nothing more can come from that token, and then revoke the trader's tokens. That also
removes their password. The answer contains a new token. Whoever gets it is this trader from then on, so hand it over in a way that you trust, and
then enable the trader.

```bash
curl -s "$URL/api/revoke" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -H "x-operator: $KEY" -d '{"name":"'"$WHO"'"}'
```

**A closing auction must not take place.** Halt the market, cancel all orders of everybody, and then close the auction. Nothing trades, and because of the
halt nobody can get in between two of these three steps. If you end the halt first, the auction goes on: a random close that has been waiting comes
with the next event.

**The server does not answer at all**, for example because somebody has taken all connections of your network. Stop the program itself, with Ctrl+C on its
machine. Nothing trades while it is not running, nothing that was confirmed is lost, and at the next start the market is as it was. It is not halted
then, so send the halt as soon as the server runs. With three machines, it is the leader that has to be stopped.

## What is allowed in a halted market

A halt only takes something away. What the phase does not allow, a halt does not allow either.

| Phase | New orders, amends | Cancel, `CancelAll` | `OperatorCancel`, limits, `Halt`, `Resume` | Next phase |
|---|---|---|---|---|
| Pre-open, Continuous, Closed | no: "market halted" | yes | yes | yes |
| Auction, order input | no: "market halted" | yes | yes | yes, but it can't be closed if that would trade |
| Auction, no cancel and random close | no: "market halted" | no: "wrong phase" | yes | the same |

The market stays halted when its phase changes, when the server is restarted, and when another machine of a cluster becomes the leader. Only `Resume`
ends the halt.

A halt affects orders and nothing else. Everybody can still sign in and read, and the operator can revoke tokens, disable and enable traders, and choose
another leader as always.

## With a script

The commands go to the same address as orders, `POST /api/orders`. The operator needs a name like everybody else, and the operator key in `x-operator`. The
key is the part after `#operator=` in the link that the server prints, or the one that you gave it (`SEQUITUR_OPERATOR_KEY`). It does not matter which
name you use, so this script takes a new one each time. (With `--accounts password` or `--accounts operator`, the first call needs
`-H "x-operator: $KEY"` too.)

```bash
URL=http://localhost:8080
NOW=$(date +%s)
TOKEN=$(curl -s "$URL/api/join" -H "content-type: application/json" -d '{"name":"op-'$NOW'"}' | sed 's/.*"token":"\([^"]*\)".*/\1/')
curl -s "$URL/api/orders" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -H "x-operator: $KEY" -d '{"type":"Halt","ref":"halt-'$NOW'"}'
curl -s "$URL/api/orders" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -H "x-operator: $KEY" -d '{"type":"OperatorCancel","everybody":true,"ref":"cancel-'$NOW'"}'
curl -s "$URL/api/status"
```

**Use a new `ref` for every new command.** If you reuse one, the server takes the command for the old one: nothing happens, and you get the old answer, even
if the market is not halted any more. The status says what is true now, and that is why it comes last. All operators share one set of refs: the same
command with the same `ref` from two of them counts once, and another command with that `ref` is refused.

The reply to one of these commands contains the engine's answer, so you don't need a copy of the market to read it:

```json
{"seq":128,"answer":[{"type":"Cancelled","orderId":7,"remainingQty":5},{"type":"Cancelled","orderId":3,"remainingQty":2},{"type":"AllCancelled","orders":2}],"lines":[],"last":128,"online":3}
```

| In `answer` | Meaning |
|---|---|
| `Halted`, `since` | the market has been halted since this event. That is an earlier one than `seq` if it was halted already |
| `Resumed`, `since` | the market goes on. `since` is the event that had halted it, or null if it was not halted |
| `Cancelled`, `orderId`, `remainingQty` | this order is gone, and this much of it was left |
| `AllCancelled`, `orders` | the end of the list, with the number of orders. 0 means that there were none |
| `Disabled`, `since` | the trader has been disabled since this event. That is an earlier one than `seq` if they were disabled already. The list of their cancelled orders follows |
| `Enabled`, `since` | the trader may trade again. `since` is the event that had disabled them, or null if they were not disabled |
| `CancelAllRejected` | a trader wanted to cancel all of their orders where the phase allows no cancels. All of them are still there |

`GET /api/status` tells everybody the market's `phase`, and `halted`: the event since which it has been halted, or null. If the server is not running,
`npm run recover -- data/market` shows the same, and also who is disabled. For any log, `npm run replay -- <log>` does.

**No answer?** Send the same command again, this time with the same `ref`. It counts once, and you get the first answer. That is also true after the server
has restarted, but then `answer` can be missing: it is only computed again for events after the last snapshot, and an ordinary stop writes a snapshot.
Without an `answer` the command counts all the same.

Without a `ref`, a second command is a new command: it also cancels what has come in since the first one. With 10,000 orders or more, `answer` contains only
the last line, with their number.

| Status | What to do |
|---|---|
| 200 | it is in the log and on the disk, and it counts |
| 400 | the command is wrong, for example a name that nobody has. Nothing has happened, and `error` says what is wrong |
| 401 | the token is older than an hour. For 30 days, `POST /api/join` with the name and the old token gives a new one. If the token was revoked, only the operator can give a new one |
| 403 | the key is missing or wrong, or these are somebody else's orders. With `why` "disabled": the operator has disabled the sender |
| 429 | only for a trader's `CancelAll`: 3 at once, then one every 2 seconds, and 50 a second for all traders together. For the operator there is no limit |
| 503 "not confirmed", "no leader" | only in a cluster: see [below](#on-three-machines) |

## If your connection is lost

Your orders stay in the market when you go away, your program crashes or your line is dead. If you don't want that, ask for cancel on disconnect. If the server
then hears nothing from you for the number of seconds you chose, it cancels all of your orders, as if you had sent `CancelAll` yourself. **It is off
until you ask for it.** On the page it is the checkbox under "Your open orders", with 60 seconds. In a script, after `TOKEN` from above:

```bash
curl -s "$URL/api/alive" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -d '{"cancelAfter":60}'
curl -s "$URL/api/alive" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -d '{}'
curl -s "$URL/api/alive" -H "content-type: application/json" -H "authorization: Bearer $TOKEN" -d '{"cancelAfter":0}'
```

The first command turns it on, with 10 to 600 seconds. The second one only says "I am here", and the answer says what is set. The third one turns it off.

- **Every request with your token shows that you are here**: an order, a request for the log, or the second command above. All of your windows and programs count
  together and share one timer, so the last one to set it decides. A request for the log can wait up to 25 seconds for its answer, so with less than
  about 40 seconds your program has to call `/api/alive` in between. Send it at least three times within the time you chose, because one of them may
  get lost.
- **It covers the orders you have now and later ones**, until you turn it off. After a cancel it stays on. You can come back and trade at any time.
- **Closing the page or signing out counts as being gone.** The orders are cancelled when the time is over, not at once. If you want them out now, cancel
  them.
- **A computer or a phone that sleeps is gone too.** Browsers stop pages in the background sooner or later, above all on a phone. If your orders have to
  stay in that case, leave the box empty.
- **Where nobody can cancel, the timer can't either.** In the last part of an auction your orders stay (see the table above) and take part in it. What is
  left is cancelled as soon as the phase allows it. During a halt, cancels are allowed.
- **It is visible in the log**, as a `CancelAll` with your pseudonym and a `ref` that begins with `disconnected-`. So everybody who can read the log can see
  that you were gone. Whether the timer is set is only in `names.key`.

**It is the best that the server can do, not a promise.** The orders are cancelled a few seconds after your time is over, not at the same moment. While the server
is not running nobody cancels anything, and nothing trades either. After a restart, and after a change of the leader, everybody has their whole time again,
because the new leader can't know whom the old one had heard from. If your line to the server is dead, your orders can trade until the time is over.
And if many traders fall silent at once, the limit for all commands together applies here too, so it takes a little longer.

The [metrics](monitoring.md) show the operator how many timers are set and how often one has fired. The operator can't set one for somebody else. If the
operator revokes a trader's tokens, the server hears nothing more from that trader, so with a timer their orders are cancelled too.

## What have the operators done?

Everything that an operator does to the market is an event. So it is in the log for good, with its place, its time (`ts`, milliseconds since 1970) and its
`ref`:

```bash
grep -E '"type":"(Halt|Resume|OperatorCancel|Disable|Enable|ConfigSet|PhaseChange)"' data/market/log.ndjson
```

A request that was refused is not there, because it did nothing. What a cancel did follows from the events before it: `npm run feed -- <log> --level 3` shows
for every event which orders it took out of the book.

All operators have the same key, so the log can't say which of them it was. Whoever sends commands with a script can put their name into the `ref`, for
example `vikram-halt-17`. That is a note, not a proof. Revoking tokens is not a command to the market: it is recorded in `names.key`, without a time.

## On three machines

Any machine takes the command and hands it to the leader. It counts once it is confirmed, which means that it is on two disks. It then has the same place among
the orders on all machines: whatever came before it has counted, and nothing that comes after it gets in.

- **"Not confirmed"** means that nobody knows yet. Send it again with the same `ref`.
- **"No leader"** means that no machine leads. No order is confirmed either then, so nothing trades until you have chosen a leader
  ([cluster.md](cluster.md)).

The timer for cancel on disconnect is set on all three machines, but only the leader counts the seconds. The others tell it once a second whom they have heard
from, and it waits two seconds longer than you chose, so that it hears of you in time. A leader that can't reach any other machine cancels nothing,
because it could not confirm the cancel.

A machine can be behind the others, for example right after its start. It waits up to two seconds, so that the reply can contain the `answer`. If it is still
behind then, the reply has only the `seq`: the command is confirmed and counts, but this machine has not heard of it yet. Its status is then outdated
as well, and `last` says how far it goes: as long as `last` is below that `seq`, `halted` says nothing about your command. Ask again, or ask the leader.

## What it does not do

- It does not cancel anything when a trader's connection ends, unless the trader [asked for it](#if-your-connection-is-lost). A phone that sleeps for a minute is
  no reason to lose one's orders.
- It does not halt the market by itself when prices jump, and it does not end a halt by itself. The engine has no clock.
- It does not take back trades.
- It does not say which operator gave a command: they all have the same key.
