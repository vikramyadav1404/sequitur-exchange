# Sequitur

**A deterministic order book and matching engine, with tested crash recovery and three-machine replication.**

[![CI](https://github.com/vikramyadav1404/sequitur-exchange/actions/workflows/ci.yml/badge.svg)](https://github.com/vikramyadav1404/sequitur-exchange/actions/workflows/ci.yml)
[![Node.js 24 or newer](https://img.shields.io/badge/node-24%20or%20newer-339933)](package.json)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**[Live demo](https://vikramyadav1404.github.io/sequitur-exchange/)** · **[How it is tested](docs/writeup.md)** · **[Architecture](docs/architecture.md)** · **[All documentation](docs/README.md)**

Sequitur is a small exchange written in TypeScript and built to be checked, not trusted. Every command is written to an
append-only log before it runs, so the same log always rebuilds the same market, hash for hash. That log is what brings the
market back after a crash, and what keeps three machines identical.

![The web app's four tabs: a buy order sweeps three price levels; a replay detects one changed lot; the crash simulator finds a bug after one recovery fix is undone; a book is rebuilt from LOBSTER-format messages](docs/media/demo.gif)

*In the live demo the market runs inside your browser tab. `npm run serve` starts the real server, where everyone who opens the page trades in one market.*

## The problem

A matching engine answers one question over and over: given everything that has happened, who trades with whom, and at what
price? Three things make that hard:

- **Determinism.** If two runs over the same orders can differ, no trade can be audited and no replica can be trusted.
- **Durability.** A power cut must not lose a confirmed order, and a damaged file must not quietly become a wrong market.
- **Safe failure.** When something is wrong the system has to stop and say so, and an operator must be able to halt trading
  while a runaway client floods the server.

## Engineering highlights

<table>
<tr>
<td width="50%" valign="top">

**Order book and matching engine**

Price-time priority. Limit, market, IOC, fill-or-kill and post-only orders, amendments, self-match prevention, risk limits and
a closing auction. [Features](docs/features.md)

</td>
<td width="50%" valign="top">

**Deterministic replay**

The engine is a pure function of state and event: no clock, no randomness, no I/O. The same log always ends in the same
SHA-256 state hash. [Why it holds](docs/design.md#2-determinism-argument)

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Crash recovery**

By default, an order is on disk before it is confirmed. A restart loads the newest valid snapshot and replays the rest. A
damaged log is refused, never silently truncated. [Crash recovery](docs/crash-recovery.md)

</td>
<td width="50%" valign="top">

**Three-machine replication**

An order is confirmed once two of three disks have it. The protocol uses Raft's terms, votes and commit rule; an operator
starts every election. [Cluster guide](docs/cluster.md)

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Operational safety**

One logged command halts the market, cancels every order or disables a trader. Health checks, Prometheus metrics and
per-client limits are built in. [Operations](docs/operations.md)

</td>
<td width="50%" valign="top">

**One writer, no races in the core**

One thread applies one ordered stream of commands, so matching needs no locks. A retried order counts once, and a kernel lock
keeps a second process out of the same market. [Server design](docs/operations.md#how-the-server-works)

</td>
</tr>
<tr>
<td width="50%" valign="top">

**A second engine in OCaml**

The same rules, written again in another language. CI replays random logs through both engines and compares their output byte
for byte. [OCaml engine](docs/ocaml.md)

</td>
<td width="50%" valign="top">

**No runtime dependencies**

Engine, server and replication use only Node's standard library. There is no database, message broker or web framework to
install. [Development](docs/development.md)

</td>
</tr>
</table>

## Architecture

```mermaid
%%{init: {"flowchart": {"rankSpacing": 34, "nodeSpacing": 22}, "themeVariables": {"fontSize": "19px"}}}%%
flowchart LR
  T["Traders"] --> S["Server<br/>identity, limits,<br/>retries"]
  S --> Q["Sequencer<br/>number, time"]
  Q --> L[("Event log<br/>CRC-32, fsync")]
  L --> E["Engine<br/>phase, risk,<br/>order book"]
  L <--> C["Followers<br/>cluster mode"]
  L --> R["Recovery<br/>newest snapshot,<br/>then replay"]
  L ~~~ X[" "]
  R <-. snapshots .-> E
  E --> M["Market data L2, L3<br/>positions, PnL"]

  classDef input fill:#DBEAFE,stroke:#2563EB,stroke-width:2px,color:#0B1F44
  classDef log fill:#EDE9FE,stroke:#7C3AED,stroke-width:2px,color:#24124D
  classDef core fill:#FFEDD5,stroke:#EA580C,stroke-width:2px,color:#431407
  classDef feed fill:#DCFCE7,stroke:#16A34A,stroke-width:2px,color:#052E16
  classDef replay fill:#FEF9C3,stroke:#CA8A04,stroke-width:2px,color:#422006
  class T,S,Q input
  class L,C log
  class E core
  class M feed
  class R replay
  style X fill:none,stroke:none
```

1. **Input.** The server identifies the sender, applies per-client limits and recognises a retried order.
2. **Sequencing.** The command gets a number and a timestamp and goes to disk; in cluster mode, to a second machine's disk too.
3. **Matching.** The engine checks the trading phase and the risk limits, then matches by price and time.
4. **State.** Fills update the book, positions and feeds. Each browser keeps a replica and compares state hashes with the server.
5. **Recovery.** After a restart, the newest valid snapshot plus the rest of the log gives exactly the same state.

More: [architecture](docs/architecture.md) · [data structures and complexity](docs/design.md) · [design decisions](DECISIONS.md)

## Crash recovery and reliability

| Failure | What Sequitur does | Tests |
|---|---|---|
| Process killed or power lost | Sets an unfinished last write aside, loads the newest valid snapshot and replays the log | [durability](test/storage/durability.test.ts) |
| Flipped bit in the log | Refuses to open, changes nothing and reports where the damage is. A person decides what happens next | [damage](test/storage/damage.test.ts) |
| Failed `fsync` | Stops at once and confirms nothing more until it is reopened | [durability](test/storage/durability.test.ts) |
| Log edited, checksums corrected | Refuses to open if the SHA-256 chain beside the log no longer matches | [chain](test/storage/chain.test.ts) |
| Leader crashed or cut off | Confirmed orders are on a second disk. The operator promotes another machine; the old leader can confirm nothing more | [cluster](test/cluster/member.test.ts) |

**How it is tested.** A seeded [simulator](docs/crash-recovery.md#the-simulator) runs the real storage code on a disk that loses
power, fails writes and flips bits, checks every restart against a plain in-memory engine, and shrinks a failing run to the few
steps that matter. It is the Crash test tab of the demo. [TLA+ models](docs/tla.md) try every order of steps within small bounds.
The three-machine mode also ran [once on three cloud VMs](docs/cluster.md#on-three-separate-virtual-machines), with a killed
leader, a cut network and an outdated disk.

**What is guaranteed.** By default, a confirmed order survives a crash or a power cut, as long as the disk and the file system
[keep what `fsync` promised](docs/storage.md#what-is-taken-for-granted). With three machines it also survives the loss of any one
of them.

**What is not.** Failover is not automatic: without a leader, the market pauses until an operator picks one. A single machine
holds a single copy. Simulation and bounded models find bugs; they are not a proof.

## Quick start

You need [Node.js](https://nodejs.org/) **24 or newer** and Git. There is nothing else to install or configure.

```bash
git clone https://github.com/vikramyadav1404/sequitur-exchange.git
cd sequitur-exchange
npm ci
npm ci --prefix web
npm run serve
```

Open `http://localhost:8080` in two browser windows and trade between them. Then try these:

```bash
npm test                      # the whole test suite
npm run sim -- --seeds 500    # 500 runs with power cuts, failed writes and flipped bits
npm run replay -- examples/sample.ndjson --every 25 --verify examples/sample.checkpoints.ndjson
```

The suite has been run on Linux and Windows. macOS has not been tried. OCaml and Java are needed only for the
[second engine and the TLA+ models](docs/development.md#prerequisites).

## Testing

| Kind | What it checks | Command |
|---|---|---|
| Unit and property | The book against a simple reference book, on generated orders | `npx vitest run test/book` |
| Integration | The live server over real HTTP | `npx vitest run test/server` |
| Crash recovery | Power cuts, torn writes, flipped bits | `npm run sim -- --seeds 500` |
| Stress | Long logs, huge events, kills, low memory | `npm run stress -- --events 300000` |
| Multi-machine | Replication on simulated networks and disks | `npm run cluster:sim -- --seeds 1000` |
| Second engine | OCaml and TypeScript print the same bytes | `npm run ocaml:diff` |
| Formal models | Recovery, matching, amendments, replication | `npm run tla` |

Every push runs the type checks, the whole suite, simulator and stress runs, the OCaml comparison and the web build. Each rule in
[SPEC.md](SPEC.md) names the test that checks it, and mutation testing checks the tests themselves. The [bug diary](BUG_DIARY.md)
has the bugs found along the way, each with a small example. [More on testing](docs/testing.md)

## Technology

TypeScript (strict) on Node.js · React and Vite for the web app · OCaml for the second engine · TLA+ for the models · Vitest,
fast-check and Stryker for testing · GitHub Actions for CI and Pages

## Status and limits

A personal engineering project, not a production exchange. It has never handled real money, and nobody outside the project has
audited it.

- One symbol, with static risk limits: no margin and no credit.
- A person, not the system, decides on failover and trading halts.
- Speed depends on the machine. [One laptop's numbers](docs/development.md#one-measurement) and how to measure your own.

[All known limits](docs/limitations.md). Possible next steps: a long test across regions, automatic halts when prices jump, and
more days of real market data.

## License

[MIT](LICENSE)
