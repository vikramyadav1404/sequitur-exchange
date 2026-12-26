# Features

Each row names one command that shows the feature. Entries like D43 refer to [DECISIONS.md](../DECISIONS.md), where the reasons
are. Every rule behind a feature is in [SPEC.md](../SPEC.md), with the test that checks it.

## Trading

| Feature | What it does | Decision |
|---|---|---|
| Order types | Limit, market, IOC, fill-or-kill and post-only.<br>Try it: `npx vitest run test/stories/fokPostOnly.stories.test.ts` | D27, D28 |
| Amend | Changes the price, the quantity or both. The quantity is that of the whole order, including what has filled, so lots that fill while an amend is in flight are never traded twice. The order keeps its place in the queue if the price is unchanged and no more is left than before; otherwise it goes to the back.<br>Try it: `npx vitest run test/stories/amendWhole.stories.test.ts` | D29, D87 |
| Self-match prevention | Every order belongs to a participant. Four modes decide what happens when someone would trade with themselves: cancel the resting order, cancel the incoming one, cancel both, or decrement and cancel.<br>Try it: `npx vitest run test/stories/amendStp.stories.test.ts` | D19, D30, D31 |
| Pre-trade risk gate | Maximum order quantity, maximum absolute position (open orders count as if filled), a price collar around the last trade, and overrides per participant. Limits are set by a logged `ConfigSet` command.<br>Try it: `npx vitest run test/risk` | D32-D34 |
| Trading phases and closing auction | Pre-open, continuous, closing auction (input, no-cancel, random close) and closed. The auction finds one price by maximum volume, then minimum surplus, market pressure and distance from the reference price.<br>Try it: `npx vitest run test/auction` | D42-D44 |
| Positions and PnL | FIFO lots, the exact average entry as a fraction, and integer realised PnL, all rebuilt from the log.<br>Try it: `npm run replay -- examples/sample.ndjson` (printed at the end) | D35 |
| Market data | L2 (price levels) and L3 (every order) feeds with gap detection, and an indicative price during the auction.<br>Try it: `npm run feed -- examples/sample.ndjson --level 3` | D16, D36 |

## Running a market

| Feature | What it does | Decision |
|---|---|---|
| Live server | One market for everyone who opens the page, on the durable exchange. Every browser replays the server's log and compares state hashes. A kernel lock lets only one program open a market.<br>Try it: `npm run serve`, then open `http://localhost:8080` in two windows | D58, D64 |
| Trading halt and mass cancel | An operator stops the market in any phase and resumes it where it was. All orders of one trader, or of everyone, are cancelled in one event, and every trader can cancel all of their own ([guide](halt.md)).<br>Try it: `npx vitest run test/stories/halt.stories.test.ts test/server/halt.test.ts` | D88 |
| Disabling a trader | One logged operator command cancels a trader's open orders and refuses new ones, on every machine and in every replay, until the trader is enabled again ([guide](halt.md)).<br>Try it: `npx vitest run test/stories/disable.stories.test.ts test/server/disable.test.ts` | D92 |
| Cancel on disconnect | A trader can ask for all of their orders to be cancelled when the server has not heard from them for a chosen number of seconds. Off by default. The setting survives a restart and a change of leader ([guide](halt.md#if-your-connection-is-lost)).<br>Try it: `npx vitest run test/server/absent.test.ts` | D94 |
| Accounts | A name can have a password. It is stored as a salted scrypt hash, protected against guessing, and accepted only over HTTPS or on the server's own computer. An operator can require a password for every new name, or hand out names personally ([guide](security.md#passwords)).<br>Try it: `npx vitest run test/server/passwords.test.ts` | D95 |
| Public market data | Prices, quantities and trades for everyone, without a login and without revealing whose they are. Off by default ([guide](security.md#who-can-see-what)).<br>Try it: `npx vitest run test/server/publicData.test.ts` | D96 |
| Health checks and metrics | Whether the server is alive, whether it can take orders, and metrics in the Prometheus format: orders, trades, disk and response times, queues, and how far each machine of a cluster is. Nothing in them is about a single trader ([guide](monitoring.md)).<br>Try it: `curl localhost:8080/readyz` | D93 |
| Three machines | One market on three machines. An order is confirmed once it is on two disks, one machine can be lost, an old leader can confirm nothing, and a machine with an outdated disk finds out before it counts. An operator chooses the leader and the machines vote. Not reviewed by anyone else and never used for real ([guide](cluster.md)).<br>Try it: `npm run cluster:sim`, `npm run cluster -- init`, `npm run serve -- --cluster` | D83-D86, D90 |
| Web app | Trade, amend, cancel, halt the market, change its phase, watch positions, replay and verify a log, run the crash simulator, compare LOBSTER files ([details](development.md#the-web-app)).<br>Try it: [Live demo](https://vikramyadav1404.github.io/sequitur-exchange/), or `cd web && npm install && npm run dev` | D47, D57 |

## Storage and recovery

| Feature | What it does | Decision |
|---|---|---|
| Event log | NDJSON, one line per event, with a CRC-32 per record (format v3). Logs in formats v1 and v2 still load.<br>Try it: `npm run replay -- examples/sample.ndjson` | D14, D22, D38 |
| Deterministic replay | The same log gives the same SHA-256 state hash and the same checkpoints.<br>Try it: `npm run replay -- examples/sample.ndjson --every 25 --verify examples/sample.checkpoints.ndjson` | D12, D15 |
| Durability and crash recovery | A choice of `fsync` policies, one of them with a shared `fsync` for orders that arrive together, atomic snapshots, and recovery after a crash. A damaged log is refused instead of cut, and whatever recovery takes off a log is kept ([guide](crash-recovery.md)).<br>Try it: `npm run simulate -- --dir run1 --n 300 --snapshot-every 50`, then `npm run recover -- run1` | D37-D41, D63 |
| Tamper detection | A file beside the log records the log's SHA-256 after every hundredth event and at every stop. A start refuses a log in which an event was changed, removed, inserted, moved or cut off, even if every checksum is right. Someone who can also rewrite that file is only caught by a line that was kept elsewhere ([guide](storage.md#has-somebody-changed-the-log)).<br>Try it: `npx vitest run test/storage/chain.test.ts` | D97 |
| Long logs and large events | A log is read in pieces, never as a whole, and an event can have any number of outputs. What a market must remember forever takes a few bytes per order.<br>Try it: `npm run stress -- --events 300000` | D65-D69 |

## Correctness tools

| Feature | What it does | Decision |
|---|---|---|
| Crash simulator | One seed drives commands, power cuts, failed `fsync` calls, flipped bits and restarts against the durable exchange. A failing seed prints a short list of steps and the command that runs it again ([guide](crash-recovery.md#the-simulator)).<br>Try it: `npm run sim -- --seeds 500` | D48 |
| A second engine in OCaml | The books, risk gate, phases, auction and log reader, written again. Both engines replay the same logs and must print the same bytes ([guide](ocaml.md)).<br>Try it: `npm run ocaml:diff` (needs OCaml) | D54 |
| Model of recovery | A TLA+ model of the log, snapshots and recovery. TLC checks every order of steps and faults within bounds, and must find a counterexample for every version of the model with one step left out ([guide](tla.md)).<br>Try it: `npm run tla` (needs Java) | D51 |
| Model of matching | A TLA+ model of price-time priority, amends, self-match prevention and the position limit. Within small bounds it has exactly the same states and steps as the engine.<br>Try it: `npm run tla` (needs Java), `npx vitest run test/engine/smallWorld.test.ts` | D72 |
| Model of an amend in flight | One order whose sender changes it while others trade with it. Requests arrive late, twice, or after a fill, and nobody may get more than they asked for. Within its bounds the engine has exactly the same states and steps.<br>Try it: `npm run tla` (needs Java), `npx vitest run test/engine/amendWorld.test.ts` | D87 |
| Models of three machines | A TLA+ model of the protocol that is in use, and an earlier model of the [first design](three-machines.md), in which an operator locked machines. Each tries every order of steps within bounds, and a promise must break for every rule that is left out.<br>Try it: `npm run tla` (needs Java), `npm run machines`; one story: `npm run machines -- --skip lock` | D61, D62, D83 |
| Real market data | Reads NASDAQ data in the LOBSTER format, rebuilds the book through the L3 client and compares it with the published book after every row ([guide](market-data.md)).<br>Try it: `npm run lobster -- examples/lobster/tiny_message_3.csv examples/lobster/tiny_orderbook_3.csv` | D52, D53, D56 |
| Two price-level structures | A sorted array (the default) or a tick ladder behind one interface, with identical results.<br>Try it: `npx vitest run test/book/ladder.prop.test.ts` | D45 |
| Benchmarks | The matching core alone, with a seeded workload, warm-up and a latency histogram per command; and storage: long logs, large events, snapshots and memory ([guide](development.md#benchmarks)).<br>Try it: `npm run bench`, `npm run bench:large` | D46, D66 |
| Mutation testing | Stryker changes the core in small ways and reports the changes that no test notices.<br>Try it: `npm run test:mutation` | D25, D26 |
