# Security

Who can do what to a market, and what stops them.

This guide is for whoever lets others into a market (`npm run serve`), and for whoever wants to know what has been considered. The decisions are D75 to D77,
D91 and D95 to D97 in [DECISIONS.md](../DECISIONS.md). The rules and their tests are N44 to N70, N80 to N89 and N113 to N147 in [SPEC.md](../SPEC.md).

Nobody from outside has reviewed this. The tests show that certain attacks do not work. They can't show that there are no others.

## Where trust ends

| From | To | What is checked there |
|---|---|---|
| anybody who can reach the port | `src/server/http.ts` | host, origin, address, method, sizes, times, and how much one client takes |
| a request with a token | `src/server/market.ts` | whose name it is, whose order it is, how many commands a second, and whether the ref is new |
| a command | `parseCommand` (`src/log/eventLog.ts`), then the engine | every field, and then the rules of the market |
| the server | the browser | the page may run only its own scripts and talk only to its own server. A replica checks every line and the state hashes |
| other users of this computer | the files of the market | file permissions, the lock, checksums, which find mistakes, and `log.chain`, which finds a changed log ([storage.md](storage.md#has-somebody-changed-the-log)) |

The engine knows nothing about names, tokens or HTTP. A request that is refused before it reaches the engine is in no log and changes no state.

## Who somebody is, and what they may do

These are two questions, asked one after the other: `caller()` finds out who sends a request, and then each call decides whether that person may do it.

| Call | Anybody | With a token | With the operator's key as well |
|---|---|---|---|
| `GET /`, `GET /api/status`, `GET /livez`, `GET /readyz` | yes | yes | yes |
| `GET /metrics` | only with the key for it (D93) | no | yes, even without a token |
| `POST /api/join` | a free name, if `--accounts` is `open` | their own name again | a free name |
| `POST /api/register`: a new name with a password | a free name, if `--accounts` is not `operator` | the same | a free name |
| `POST /api/login` | whoever knows the password of a name | the same | the same |
| `POST /api/password` | no | their own, with the current one | their own, with the current one |
| `POST /api/alive`: cancel on disconnect | no | their own | their own |
| `GET /api/market` | only with `--public-data` | the same | the same |
| `GET /api/log`, `GET /api/state` | only with `--public-log` | yes | yes |
| `POST /api/orders`: a new order | no | in their own name | in their own name |
| `POST /api/orders`: cancel, amend | no | their own orders | their own orders |
| `POST /api/orders`: cancel all orders | no | their own orders | their own orders |
| `POST /api/orders`: phase, config, halt, resume, cancel all orders of one trader or of everybody, disable or enable a trader | no | no | yes |
| `POST /api/revoke` | no | their own name | the name of any trader |
| `GET /api/names`: whose pseudonym is whose | no | no | yes, even without a token |

A name belongs to whoever takes it first. From then on a **token** proves it, with [a password](#passwords) or without one:
`name.pseudonym.claim.time.proof`. The proof is an HMAC-SHA-256 with the key of the market, compared in constant time.

- **Lifetime.** A token is good for requests for an hour, and for 30 days for one purpose: to get a new one. The page does that by itself.
- **Revoking.** `POST /api/revoke`, or the button "Sign out elsewhere", makes all tokens of this name worthless, and whoever asked gets a new one. The operator
  can do it for a trader who has lost their token or password, with `{"name":"Asha"}`, and hand over the new token. A link does that: the address of
  the page with `#token=<token>` after it. The page asks before it takes the name. The part after `#` is not sent to any server.
- **Sending it again.** Whoever has a token can use it again: it is like a key, not like a signature. Against a request that arrives twice there are refs
  (D59): the same command with the same ref counts once. A server that others can reach requires a ref with every command.
- **What others see** is the trader's pseudonym, for example `T-7K2M9QX4` (D91). Everybody with a token gets the whole log, and the log contains pseudonyms
  in place of names. The name is only in the trader's own token and in `names.key`, and only the operator can ask for it. A pseudonym hides who somebody
  is, but not what they do: which orders come from the same trader is what the log is about. Whoever traded before D91 is in the log with their name,
  and stays there.
- **Disabling a trader** ([halt.md](halt.md), D92) takes one command. It cancels their orders and refuses every new one, and it is in the log. The trader can
  still read. To take that away as well, revoke their tokens.
- **What an operator did** to the market is in its log, with the time and the ref ([halt.md](halt.md#what-have-the-operators-done)). All operators have one key,
  so the log can't say which of them it was. Refused requests are not recorded anywhere, not even those with a wrong key.
- **House traders and traders of an imported log** can't be claimed. A token proves nothing for them, and nobody can trade as them, not even with the right
  key.

## Who can see what

| | Somebody without a name | A trader | The operator |
|---|---|---|---|
| that there is a market, its phase, how many traders are there, how many events the log has | yes | yes | yes |
| prices with the total quantity at each, the last trades, what an auction would do now | with `--public-data` | yes | yes |
| which orders come from the same trader, when they were changed or cancelled, what was refused, that trader's limits and position: all of the log, under a pseudonym | with `--public-log` | yes | yes |
| whose pseudonym it is | no | only their own | yes |
| that somebody uses cancel on disconnect | no | only for themselves, until it fires | how many do |
| a password | no | no | no, only the record of it in the file |

Two of these lines reveal more than a real exchange does. There, a trader sees the prices and their own orders, but not all orders of the others. Here every
browser replays the whole log and checks the server with it (D58), and that needs the log. If that is too much for a market, this server is the wrong
one for it: a pseudonym hides a name, not what somebody does.

**`GET /api/market`** (D96) is for a program, or a page of your own, that only shows prices:

```bash
curl -s "$URL/api/market"
```

```json
{"at":"9f31c07a-5","phase":"Continuous","halted":false,"lastPrice":101,"bids":[[100,7],[99,12]],"asks":[[102,3]],"trades":[{"ts":1766700000000,"price":101,"qty":2,"side":"Buy"}]}
```

- **What it contains**: the best 20 prices of each side with the total quantity at each, and the last 50 trades since the server was started. During a closing
  auction there is also `auction`, with the price and the volume that it would have now. It contains no order number, no pseudonym and no event number.
- **Waiting for changes**: ask again with `?after=<at>`. The answer comes when something is different, or after 25 seconds.
- **What it hides**: it is made anew four times a second at most, and only if something in it has changed. So an order that is refused, or one that comes and
  goes between two updates, leaves no trace here. (`/api/status` counts all events, for everybody, but does not say what they were.)
- **Who can read it**: pages of other sites can't, because there are no CORS headers. A program can.

## Passwords

A name alone is only as good as the browser that has its token. A trader who sets a password for their name (D95) can come back on any computer, and leaves
nothing behind when they sign out. That is what an account is here: a name, a pseudonym and a password. There is no email address, so nobody but
the operator can help somebody who has forgotten a password.

**What is stored** is a record of the password, in the line of the name in `names.key`: a random salt and the scrypt hash of both, with N=2^15, r=8, p=3. The
password itself is in no file, no log, no message and no answer. With three machines, the one that is asked makes the record, and only the record
goes to the others.

**What a password has to be**: 15 to 128 characters of any kind. There are no rules about capitals and digits, because they make passwords worse. What everybody
would try first is refused: the same piece repeated, a row of the keyboard, or little more than the name. Passwords are not compared with lists of
stolen ones, because that would need a large file or a question to another service.

**Who may send one**: only a request that comes over HTTPS (`--proxy`), or from the server's own computer. Over plain HTTP everybody on the way could read it,
and people use the same password in many places. So with `--lan` there are names and tokens only, and the page does not ask for passwords.

**Guessing.** Somebody who guesses has ten wrong passwords for a name at once, and then one a minute, from wherever they come; and 30 for all names from one
address, and then one every two seconds. The name is not locked. The owner can go on with every browser that is already signed in, but can't sign in on a
new one while somebody guesses. All wrong answers are the same, even for a name that nobody has, and take as long as a right one. That a name exists is
no secret: whoever tries to take it finds out.

**Changing a password** makes all tokens worthless. Nobody can change it with a stolen token alone, because it takes the old password too. If the operator revokes a
trader's tokens, the password is gone as well, so that nobody can come back with it. The trader gets a new token from the operator, and sets a new
password with it.

**Who gets a name at all** is up to the operator:

| `--accounts` | A new name |
|---|---|
| `open` (the default) | for everybody. A password is each trader's own choice |
| `password` | for everybody who sets a password. Others can reach such a server only with `--proxy` |
| `operator` | only from the operator: `POST /api/join` or `/api/register` with the operator's key. So a disabled trader can't come back under another name |

This is about new names. Whoever has one keeps it, even without a password. In a cluster, give all three machines the same setting, because each one applies it to the
people who come to it.

```bash
curl -s "$URL/api/join" -H "content-type: application/json" -H "x-operator: $KEY" -d '{"name":"Asha"}'
```

## What one client can take

Every number is in `LIMITS` in `src/server/http.ts`. A client is an IPv4 address or an IPv6 network (/64).

| Limit | Why this number |
|---|---|
| 1000 connections, or 64 fewer than the process may open files | each is an open file, and the market needs some for itself: without a free one it could not write its log and would have to stop |
| 100 connections of one client (not behind a proxy) | a browser opens six at most, so this is enough for a whole class or office |
| 10 seconds for the headers, 20 for the whole request, 60 to take the answer | the largest request has 2000 bytes, so this is long even for a bad line |
| 2000 bytes for a body, 8 KiB for the headers | the largest command is far smaller. A longer body is read up to 1 MB more, so that its sender sees the answer, and then cut off |
| 16 requests on one connection without an answer | browsers send one after the other, and more would pile up in memory |
| 1000 waiting for news, 100 of one client, 10 of one trader | one for each open window. Six windows of one browser is the most that HTTP/1.1 allows |
| 300 waiting for the public market data, 20 of one client | these have places of their own, so they take none from the traders. All of them get the same answer, which is made once |
| 1000 requests of one client at once, then 500 a second | checking a request costs little. This is for programs that ask without a pause. Requests with the operator's key do not count, but those with a wrong key do |
| 20 new names of one client at once, then one every six seconds | a class can join together, but nobody can take all names in a moment. Coming back with a token does not count |
| 30 passwords of one client at once, then one every 2 seconds | people mistype. A right one counts too, because each costs the server the same work |
| 10 wrong passwords for one name at once, then one a minute | with 15 characters nobody finds one in this way. A right one does not count |
| 1 password hashed at a time, 16 in line | each needs 32 MiB and keeps a processor busy for a fraction of a second, beside the market and not in its way |
| 20 commands of one trader at once, then 5 a second | nobody clicks faster (D58) |
| 3 times "cancel all my orders" of one trader at once, then one every 2 seconds | counted apart from the other commands, for a trader whose own program has used those up |
| 400 commands of all traders at once, then 200 a second | every one is written to the disk before the next one can be. It is about what an ordinary disk can do, so that no queue builds up. A command that is refused, or that is in the log already, is not written, so it does not count |
| 100 times "cancel all my orders" of all traders at once, then 50 a second | the same, but they do not wait behind the orders |
| 2 long pieces of the log at once, 64 in line, 4 of one client | packing one takes much longer than an order, and there is only one thread. Whoever loads a market asks for one after the other |

Whoever is over a limit gets 429 or 503 with `retry-after`, or is disconnected, before anything has happened.

- **The operator's requests and commands are not counted**, because the operator has to get through when there are too many of the others. The operator needs a place like
  everybody else only for a connection, and for waiting for news.
- **None of the limits applies inside the server**: recovery, snapshots, the house traders and the operator's stop do not go through HTTP.
- **Refusals are counted and printed once a minute**, not one by one, so that they can't fill a disk.

## What the server reads and what it says

- **Host names.** A request under a host name that the server was not told is refused, except for the three addresses for a program that watches the server
  ([monitoring.md](monitoring.md)). Otherwise a page of another site could let its own name point to this computer, and then be "the same site" for the
  browser (DNS rebinding).
- **Other sites.** A POST from the page of another site is refused by its `origin` and `sec-fetch-site`, and because it has to be `application/json`, which other
  sites can't send without asking first. There are no cookies, so a foreign page could use nobody's identity anyway. No other site may read an answer:
  there are no CORS headers.
- **JSON** has to be valid UTF-8, and no field may be there twice, because two programs could read `{"qty":1,"qty":77}` in two ways. Unknown fields, in the command and
  in the address, are refused and not ignored.
- **The page** has a content security policy with the hashes of its scripts, may not be shown inside another page, and sends no referrer. React writes all
  texts as text, and nothing in `web/src` writes HTML.
- **Answers** say what is wrong with the request, and nothing about files, code or keys. After a mistake in the program the answer is "something went wrong on the
  server", and the details are only on the server's own screen.

## Files

New files are 0600 and new directories 0700: only the user who runs the server can read them. The next start gives the key file and the lock of an older version the same
permissions, with a note about the key. Nothing is written through a symbolic link in the place of a new file. No request can name a file: only the page
is served, and it is read once at the start. The debugger of Node does not start on a signal.

**On Windows some of this is weaker, and some of it is missing:**

| What | On Windows |
|---|---|
| Only you can read the files | **The program does not take care of that.** Windows does not know the numbers 0600 and 0700. A file has the permissions of the folder it is in. Your own user folder is private; a folder like `C:\market` is not |
| The start notices that others could read a key | **No.** There is no note about `names.key`, and a machine of a cluster starts even if others can read its `cluster.json`. Check it yourself: `icacls <folder>` says who may read it |
| Nothing is written through a link in the place of a new file | The program looks for a link before it opens the file, because the flag with which Linux does both at once does not exist there (B52). It finds every link that already exists, but not one that somebody makes in the moment between the two. That takes the right to write in the folder, and an administrator or Developer Mode |
| The debugger does not start | A program of the same user can ask Node for it there without a signal. `npm run serve` starts Node with `--disable-sigusr1`, and then it can't (B53). If you start `dist/cli/serve.js` yourself, give Node this flag: `node --disable-sigusr1 dist/cli/serve.js`. Without it, a debugger that is open can be reached by every user of this computer |
| A new name in a folder is still there after a power cut | There is no call for that ([storage.md](storage.md#what-is-taken-for-granted)) |

**If a secret got out:**

| Secret | Where it is | What to do, and what it means |
|---|---|---|
| the key for the names | `names.key` | stop, and start once with `--new-names-key`. All tokens are worthless then, and the operator gives out new ones |
| the password records | `names.key`, and with three machines for a while also `journal.ndjson` | the reader can try passwords on their own computer, as many as it can hash. A good password lasts and a weak one does not, so everybody should set a new one |
| whose pseudonym is whose | `names.key`, and with three machines for a while also `journal.ndjson` | it can't be taken back: the reader knows who sent which order |
| the operator's key | printed at the start; in `operator.link` if others can reach the server and the output goes to a file; or your own, in `SEQUITUR_OPERATOR_KEY` | restart: there is a new one each time. If it is your own, choose another one |
| the key for the metrics | your own, in `SEQUITUR_METRICS_KEY` | choose another one and restart. The reader knows how much was traded, and nothing about any trader |
| a trader's token | in the trader's browser | "Sign out elsewhere", a new password, or the operator revokes it |
| a trader's password | with the trader, or in a password manager | the trader sets a new one, or the operator removes it |

**Backups.** Copy the whole directory while the server is stopped. The copy contains `names.key`, so keep it as private as the original. To give somebody only the
market, leave out `names.key`, `operator.link` and `journal.ndjson`. Nobody then finds out from the copy who the traders are, except for those from before
D91.

## How to run it

**For yourself**: `npm run serve`. Only this computer can connect.

**For your own network**: `npm run serve -- --lan`. The addresses and the name of this computer are allowed as host names. This is plain HTTP: whoever can listen in the network
can read tokens, and that is why no passwords are accepted. It is for a room full of friends, not for a public Wi-Fi.

**For the internet**, something with TLS has to be in front of the server, and the server has to know its name and that the proxy is there:

```bash
npm run serve -- --name market.example.com --proxy
```

`--proxy` means that the last address in `x-forwarded-for` is the client. That is only right if the proxy writes it there, and if nobody can reach the server without the
proxy. So without `--host` the server listens on this computer only. If the proxy is on another machine, add `--host <private address>` and close the port
for everybody else. It does not matter under which of its names the proxy asks the server. The proxy's own tasks are TLS, `strict-transport-security`, and
what one server can't do: keep out clients with very many addresses.

**With a tunnel, for a short time**, start the tunnel first, because its name is new each time:

```bash
cloudflared tunnel --url http://localhost:8080        # prints https://<some-words>.trycloudflare.com
npm run serve -- --name <some-words>.trycloudflare.com --proxy
```

**On a host** that starts the program itself:

```bash
PORT=8080 SEQUITUR_OPERATOR_KEY="$KEY" node --disable-sigusr1 dist/cli/serve.js --host 0.0.0.0 --name market.example.com --proxy --dir /srv/market
```

`KEY` comes from the host's own store for secrets, not from a file in the repository. Make one with
`node -p "crypto.randomBytes(24).toString('base64url')"`. Let the server run as a user of its own who owns only `/srv/market`.

The server does not start, and says why, if `--host` lets others in without `--lan` or `--name`, if `--proxy` has no `--name`, if the operator's key could be guessed, if the port or a
name makes no sense, or if the process may open too few files. It never falls back to a default instead.

## Three machines

The connections between the machines of a cluster have a port, keys and TLS of their own ([cluster.md](cluster.md#security)). `cluster.json` is a secret, and on Linux and macOS a
machine does not start if other users can read it.

## What is left

- **Many addresses.** The limits are per address. Whoever has very many can take all connections, all names, or a large part of the commands. When they leave, the connections are
  free again. Names that have sent a command are not, and nobody can delete one.
- **A stolen token can keep your orders alive, or cancel them.** Whoever has it can do both anyway, with an order and with a `CancelAll`. Cancel on disconnect (D94) is no protection
  against that, because their requests count as yours.
- **The log says which orders belong together.** With a token everybody can read all of it. That is how the replicas work (D58). A pseudonym is not anonymity: whoever knows from
  somewhere else that one order was yours knows all of them (D91).
- **Anybody can find out that a name is taken**, by trying to take it. They do not find out which pseudonym it has.
- **Whoever comes first has the name.** Nobody proves who they are outside of this market. So a disabled trader can come back under another name, with nothing in their hands, unless only
  the operator gives out names (`--accounts operator`).
- **Signing out** removes the token from this browser if the trader has a password. A copy that somebody made before is still good. Against that there is "Sign out elsewhere", or a new
  password.
- **A password is the only proof.** There is no second factor, like a code on a phone.
- **A name with a password is taken for good** as soon as it is made, and there is room for 1000. On an open server somebody with many addresses could take them all.
- **A script inside the page** could use the token that is in the browser. The content security policy makes that hard, not impossible. A browser extension can do it in any case.
- **The same user, or the administrator, of this computer** can read and change everything. If they change only the log, the next start notices it. If they make a new `log.chain` as well,
  only somebody who has kept a line that the server printed can find out ([storage.md](storage.md#has-somebody-changed-the-log)). There is no signature, because the key for it would
  be on the same computer.
- **The old lock** (D64) is a socket with a name that can be guessed, in the folder for temporary files. Another user of a shared Linux computer could take it first, and then the
  server does not start. In that case set `TMPDIR` to a folder of your own.
- **The fonts of the page come from Google**, which sees the address of whoever opens it. Without them the page uses a system font.
- **An older version of this program** does not know the new tokens, claims and pseudonyms. A version from before D95 does not know passwords either: with the first change it makes to a name,
  the password is gone. On a market that this version has used, it would take every name with a command for taken, and accept no token. The market itself is not touched
  by that.
- **What was tried**: nginx with TLS in front of the server, on one computer. That a link and the debugger are stopped on Windows was tried with Node for Windows.
  **What was not tried**: a real attack over a network, a tunnel with these settings, and file permissions on Windows and macOS.
