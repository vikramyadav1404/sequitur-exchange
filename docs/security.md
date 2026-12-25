# Security: who can do what to a market, and what stops them

For somebody who lets others into a market (`npm run serve`), and for somebody who wants to know what was thought of. The decisions are D75 to
D77 and D91 in [DECISIONS.md](../DECISIONS.md), the rules with their tests are N44 to N70 and N80 to N89 in [SPEC.md](../SPEC.md). Nobody from outside has examined
this. The tests show that certain attacks do not work. They can't show that there are no others.

## Where trust ends

| From | To | What is checked there |
|---|---|---|
| anybody who can reach the port | `src/server/http.ts` | host, origin, address, method, sizes, times, how much one client takes |
| a request with a token | `src/server/market.ts` | whose name it is, whose order it is, how many commands a second, if the ref is new |
| a command | `parseCommand` (`src/log/eventLog.ts`), then the engine | every field; then the rules of the market |
| the server | the browser | the page may run only its own scripts and talk only to its own server; a replica checks every line and the state hashes |
| other users of this computer | the files of the market | the rights of the files; the lock; checksums, which find mistakes, not forgeries |

The engine knows nothing about names, tokens or HTTP. A request that is refused in front of it is in no log and changes no state.

## Who somebody is, and what he may do

Two questions, asked one after the other: `caller()` finds out who sends a request, and then each call decides if he may do that.

| Call | Anybody | With a token | With the operator's key as well |
|---|---|---|---|
| `GET /`, `GET /api/status`, `GET /livez`, `GET /readyz` | yes | yes | yes |
| `GET /metrics` | only with the key for it (D93) | no | yes, without a token as well |
| `POST /api/join` | a free name | his own name again | - |
| `GET /api/log`, `GET /api/state` | only with `--public-log` | yes | yes |
| `POST /api/orders`: a new order | no | in his own name | in his own name |
| `POST /api/orders`: cancel, amend | no | his own orders | his own orders |
| `POST /api/orders`: cancel all orders | no | his own orders | his own orders |
| `POST /api/orders`: phase, config, halt, resume, cancel all orders of somebody or of everybody, disable or enable a trader | no | no | yes |
| `POST /api/revoke` | no | his own name | every name of a trader |
| `GET /api/names`: whose pseudonym is whose | no | no | yes, without a token as well |

There are no passwords and no accounts. A name belongs to whoever takes it first, and a **token** proves it from then on:
`name.pseudonym.claim.time.proof`. The proof is an HMAC-SHA-256 with the key of the market, compared in constant time.

- It is good for requests for an hour, and for 30 days for one thing: to get a new one. The page does that by itself.
- **Taking it back**: `POST /api/revoke`, or the button "Sign out elsewhere". Then all tokens of this name are worthless, and whoever asked gets
  a new one. The operator can do it for somebody who has lost his token: `{"name":"Asha"}`, and hand the new one over.
- **Sending it again** is possible for whoever has it: a token is like a key, not like a signature. Against a request that is sent twice there are
  refs (D59): the same command with the same ref counts once. A server that others can reach wants a ref with every command.
- **What the others see of him** is his pseudonym, for example `T-7K2M9QX4` (D91). Everybody with a token gets the whole log, and it has this in place of the name. The name is in his own token and in
  `names.key`, and only the operator can ask for it. It hides who somebody is, but not what he does: which orders come from the same trader is what the log is about. Whoever was there before D91 is in
  the log with his name, and stays there.
- **To put somebody out**: disable him ([halt.md](halt.md), D92). That one command cancels his orders and refuses every new one, and it is in the log. He can still read. To take that away as well, take his tokens back.
- **What an operator has done** to the market is in its log, with the time and the ref ([halt.md](halt.md#what-have-the-operators-done)). All operators have one key, so the log can't say which of
  them it was. A request that was refused is written down nowhere, also not one with a wrong key.
- It proves nothing for the traders of the house or of an imported log. Nobody can trade as them, even with the right key.

## What one client can take

Every number is in `LIMITS` in `src/server/http.ts`. A client is an IPv4 address or an IPv6 network (/64).

| Limit | Why this number |
|---|---|
| 1000 connections, or 64 less than the process may open files | each is an open file, and the market needs some for itself: without a free one it could not write its log and would have to stop |
| 100 connections of one client (not behind a proxy) | a browser opens six at most, so this is a whole class or office |
| 10 seconds for the headers, 20 for the whole request, 60 to take the answer | the largest request has 2000 bytes, so this is long even for a bad line |
| 2000 bytes for a body, 8 KiB for the headers | the largest command is far below. A longer body is read up to 1 MB more, so that its sender sees the answer, and then cut off |
| 16 requests on one connection without an answer | browsers send one after the other; more would pile up in memory |
| 1000 waiting for news, 100 of one client, 10 of one trader | one for each open window. Six windows of one browser is the most that HTTP/1.1 allows |
| 1000 requests of one client at once, then 500 a second | checking a request costs little. This is for programs that ask without a pause. Requests with the operator's key do not count, but ones with a wrong key do |
| 20 new names of one client at once, then one every six seconds | a class can join together, but nobody can take all names in a moment. Coming back with a token does not count |
| 20 commands of one trader at once, then 5 a second | nobody clicks faster (D58) |
| 3 times "cancel all my orders" of one trader at once, then one every 2 seconds | counted apart from the other commands, for a trader whose own program has used those up |
| 400 commands of all traders at once, then 200 a second | every one is written to the disk before the next one can be. It is about what an ordinary disk can do, so that a line does not grow. A command that is refused, or that is in the log already, is not written, so it does not count |
| 100 times "cancel all my orders" of all traders at once, then 50 a second | the same, but they do not wait behind the orders |
| 2 long pieces of the log at once, 64 in line, 4 of one client | packing one takes much longer than an order, and there is only one thread. Whoever loads a market asks for one after the other |

Whoever is over a limit gets 429 or 503 with `retry-after`, or is disconnected, before anything has happened. **The operator's requests and commands are not counted**: he has to get
through when there are too many of the others. Only for a connection, and for waiting for news, he needs a place like everybody. **None of the limits applies inside the server**: recovery,
snapshots, the traders of the house and the operator's stop do not go through HTTP. Refusals are counted and printed once a minute, not one by one, so that they can't fill a disk.

## What the server reads and what it says

- A request under a **host name** that the server was not told is refused, except for the three addresses for a program that watches the server ([monitoring.md](monitoring.md)). Otherwise a page of another site could let its own name point to
  this computer, and then be "the same site" for the browser (DNS rebinding).
- A **POST from the page of another site** is refused: by its `origin` and `sec-fetch-site`, and because it has to be `application/json`, which
  other sites can't send without asking first. There are no cookies, so a foreign page could use nobody's identity anyway. No other site may read
  an answer: there are no CORS headers.
- **JSON** has to be valid UTF-8, and no field may be there twice: two programs could read `{"qty":1,"qty":77}` in two ways. Unknown fields, in the
  command and in the address, are refused, not ignored.
- **The page** has a content security policy with the hashes of its scripts, may not be shown inside another page, and sends no referrer. React
  writes all texts as text; nothing in `web/src` writes HTML.
- **Answers** say what is wrong with the request, and nothing about files, code or keys. After a mistake in the program the answer is
  "something went wrong on the server", and the details are only on the server's own screen.

## Files

New files are 0600 and new directories 0700: only for the user who runs the server. The key file and the lock of an older version are made so at the
next start, with a note about the key. Nothing is written through a symbolic link in the place of a new file. No request can name a file: the
only thing that is served is the page, and it is read once at the start. The debugger of Node does not start on a signal.
On Windows a file has the rights of the folder it is in. Your own user folder is private; a folder like `C:\market` is not.

| Secret | Where | If somebody has read it |
|---|---|---|
| the key for the names | `names.key` | stop, start once with `--new-names-key`. All tokens are worthless then; the operator gives out new ones |
| whose pseudonym is whose | `names.key`; with three machines for a while also `journal.ndjson` | it can't be taken back: he knows who has sent which order |
| the operator's key | printed at the start; in `operator.link` if others can reach the server and the output goes to a file; or your own, in `SEQUITUR_OPERATOR_KEY` | start again: there is a new one each time. Your own: choose another one |
| the key for the metrics | your own, in `SEQUITUR_METRICS_KEY` | choose another one and start again. He knows how much was traded, and nothing about anybody |
| a trader's token | in his browser | "Sign out elsewhere", or the operator does it |

**Backups**: copy the whole directory while the server is stopped. The copy has `names.key` in it, so keep it as private as the original. To give
somebody only the market, leave out `names.key`, `operator.link` and `journal.ndjson`: then nobody finds out from it who the traders are, except for the ones from before D91.

## How to run it

**For yourself**: `npm run serve`. Only this computer can connect.

**For your own network**: `npm run serve -- --lan`. The addresses and the name of this computer are allowed as host names. This is plain HTTP: whoever can
listen in the network can read tokens. For a room full of friends, not for a public Wi-Fi.

**For the internet** there has to be something with TLS in front of it, and the server has to know its name and that it is there:

```bash
npm run serve -- --name market.example.com --proxy
```

`--proxy` means: the last address in `x-forwarded-for` is the client. It is only right if the proxy writes it there, and if nobody can
reach the server without the proxy: so without `--host` it listens on this computer only. If the proxy is on another machine, add
`--host <private address>` and close the port for everybody else. Under which
of its names the proxy asks the server does not matter. The proxy's own tasks are TLS, `strict-transport-security`, and what one server
can't do: keep out clients with very many addresses.

With a tunnel for a short time, start the tunnel first, because its name is new each time:

```bash
cloudflared tunnel --url http://localhost:8080        # prints https://<some-words>.trycloudflare.com
npm run serve -- --name <some-words>.trycloudflare.com --proxy
```

**On a host** that starts the program itself:

```bash
PORT=8080 SEQUITUR_OPERATOR_KEY="$KEY" node dist/cli/serve.js --host 0.0.0.0 --name market.example.com --proxy --dir /srv/market
```

where `KEY` comes from the host's own store for secrets, not from a file in the repository. Make one with
`node -p "crypto.randomBytes(24).toString('base64url')"`. Let it run as a user of its own who owns only `/srv/market`.

The server does not start, and says why, if `--host` lets others in without `--lan` or `--name`, if `--proxy` has no `--name`, if the operator's key
could be guessed, if the port or a name makes no sense, or if the process may open too few files. There is no default that would do instead.

## Three machines

The connections between the machines of a cluster have their own port, their own keys and TLS of their own: [cluster.md](cluster.md), "Security". `cluster.json` is a secret, and on Linux and macOS a machine
does not start if other users can read it.

## What is left

- **Many addresses.** The limits are for each address. Whoever has very many can take all connections, all names, or a large part of the commands.
  When he goes, the connections are free again; names that have sent a command are not, and nobody can delete one.
- **Whoever has your token can keep your orders alive, or cancel them.** He can do both anyway, with an order and with a `CancelAll`. The timer for whoever is gone (D94) is no protection against him: his requests
  count as yours.
- **The log says which orders belong together.** With a token everybody can read all of it. That is how the replicas work (D58). A pseudonym is not anonymity: whoever knows from somewhere else that one
  order was yours knows all of them (D91).
- **Somebody can find out that a name is taken**, by trying to take it. He does not find out which pseudonym it has.
- **Whoever is first has the name.** Nobody proves who he is outside of this market. So whoever is disabled can come back under another name, with nothing in his hands.
- **A script inside the page** could use the token that is in the browser. The content security policy makes that hard, not impossible. An extension
  of the browser can do it in any case.
- **The same user, or the administrator, of this computer** can read and change everything. The checksums of the log have no key.
- **The old lock** (D64) is a socket with a name that can be guessed in the folder for temporary files. Another user of a shared Linux computer could
  take it first, and then the server does not start. Set `TMPDIR` to a folder of your own there.
- **The fonts of the page come from Google**, which sees the address of whoever opens it. Without them the page takes a font of the system.
- **An older version of this program** does not know the new tokens, claims and pseudonyms. On a market that this version has used, it would take every name with a
  command for taken, and no token for good. The market itself is not touched by that.
- Tried with nginx and TLS in front of it on one computer. Not tried: a real attack over a network, a tunnel with these settings, and the file
  rights on Windows and macOS.
