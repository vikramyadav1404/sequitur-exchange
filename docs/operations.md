# Operations

How to run a Sequitur server, how it works, and how to put it on the internet.

## Start a server

You need Node.js 24 or newer.

```bash
npm ci                 # once
npm ci --prefix web    # once
npm run serve
```

Open `http://localhost:8080` in two browser windows. Everyone who opens the page trades in the same market. `Ctrl+C` stops the server, and
the next start continues where it left off. The market is kept in `data/market`.

At the start the server prints a second link, for its operator. Whoever opens it can change the market phase, for example to hold a closing
auction, halt the market, cancel the orders of one trader or of everyone, and disable a trader. Keep that link private.

| Option | What it does |
|---|---|
| `--port <n>` | another port; the environment variable `PORT` does the same |
| `--dir <dir>` | another directory for the market |
| `--lan` | other devices in the same network may connect too |
| `--name <name>`, `--proxy` | the public name of the server, and that a proxy or tunnel with TLS is in front of it |
| `--accounts open\|password\|operator` | who gets a new name ([passwords](security.md#passwords)) |
| `--public-data` | prices, quantities and trades for everyone, without a login ([who can see what](security.md#who-can-see-what)) |
| `--durability group` | orders that arrive at the same moment share one `fsync`. Faster on a slow disk; after a power cut the start may ask for a decision (D98) |
| `--no-house` | without the two traders of the server itself |
| `--cluster <file>` | this is one of three machines ([cluster.md](cluster.md)) |

The first lines of `src/cli/serve.ts` describe every option.

## Guides for operators

| Situation | Guide |
|---|---|
| Something is wrong in the market, or a trader's program is out of control | [halt.md](halt.md) |
| A market does not open, or you want a backup | [storage.md](storage.md) |
| Health checks, metrics and alerts | [monitoring.md](monitoring.md) |
| Letting others in: the network, the internet, passwords, secrets | [security.md](security.md) |
| One market on three machines | [cluster.md](cluster.md) |

## How the server works

The server is the [durable exchange](crash-recovery.md) with a small HTTP interface in front of it (`src/server`, D58). It uses only
Node's own modules and runs on one thread. Each command is handled from the first check to the answer before the next one starts, so there
is one order of events and the matching core needs no locks.

1. **Orders** go to `POST /api/orders`. The server checks who sends them and whose order is being cancelled or amended, numbers new orders,
   and hands the command to the exchange: log it, `fsync`, then apply it. Everything else is the engine's answer. An amend names the whole
   order (`newTotalQty`), because lots can fill before the request arrives (D87).

2. **An order that is sent twice is still one order**, if it has a `ref`: a number that its sender chose. The log keeps it. When the same
   command arrives again with the same ref, nothing happens, and the answer names the place of the first one, even after a restart. So if an
   answer gets lost, the page sends the same command again (`src/server/sender.ts`). After ten seconds it stops and says that the order is
   not confirmed, because a later order may no longer be what the trader wants. Try it: stop the server, place an order, and start the
   server again (D59, D60).

3. **Every browser is a replica.** It receives the log line by line, exactly as it is in the file, and replays it through the same engine
   (`src/server/replica.ts`). The book, the queue, the positions and the chart therefore come from the same code that runs without a server.
   From time to time the server adds its state hash, and the page shows after which event the two were equal. In a market with a long history
   a new page starts from the server's state instead (D81).

4. **New events come by long polling.** `GET /api/log?after=<seq>&crc=<its checksum>` answers at once if there are newer events, and
   otherwise waits for the next one. Every request says where the client is. After a lost connection it goes on from there, and no event is
   missed or applied twice.

5. **Names.** Whoever takes a name first has it. The answer is a token that later requests carry. It is good for an hour, the page renews it
   in time, and "Sign out elsewhere" makes all other tokens worthless. A password is the trader's own choice, or the operator's rule (D75,
   D95). Everyone with a name can read the log, so the log does not contain names but pseudonyms like `T-7K2M9QX4`. Traders see their own
   name, and only the operator sees all of them (D91).

6. **After a crash** the server recovers as described in [crash-recovery.md](crash-recovery.md#how-recovery-works), and the open pages go on
   by themselves. Try it: kill the server while you trade, and start it again. If the market is damaged, the server says so and does not
   start.

7. **One program per market.** The server holds a lock of the operating system on a file in the market's directory. A second server,
   `recover` and `simulate --dir` stop there, whatever name they use for the directory (D64).

8. **The house.** Two simple traders keep some orders in the book while someone is connected, so that a visitor who is alone finds a market.
   They are seeded, and their orders are in the log like all others. `npm run serve -- --no-house` leaves them out, so that they do not take
   an order that was meant for somebody else.

9. **No client can take everything.** Connections, waiting requests, new names, commands and long answers are all counted, and every limit has
   its reason in [security.md](security.md#what-one-client-can-take). Requests are parsed strictly, and only under host names that the
   server was told (D76, D77).

10. **Everything is on one machine**, unless you want three. If that machine's disk dies, the market is gone. With three, every confirmed
    order is on two disks, and an operator chooses another leader if one dies ([cluster.md](cluster.md), D83 to D86).

## On the internet

GitHub Pages only serves files, so it can't run the server. Two ways that can:

**From your own computer**, for as long as it is on. [cloudflared](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
prints a public address and needs no account:

```bash
cloudflared tunnel --url http://localhost:8080
npm run serve -- --name <some-words>.trycloudflare.com --proxy
```

Start the tunnel first, because its name is new each time.

**On any host for Node programs.** Build once, then start:

```bash
npm ci --include=dev
npm ci --include=dev --prefix web
npm run serve:build
node --disable-sigusr1 dist/cli/serve.js --host 0.0.0.0 --name <name of the site> --proxy --dir <directory>
```

The port comes from the variable `PORT`. If the host does not keep the directory, the market begins again whenever the program is
restarted.

What the server protects against, what it does not, and what to do if a secret got out: [security.md](security.md).
