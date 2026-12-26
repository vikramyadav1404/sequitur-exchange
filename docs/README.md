# Documentation

New here? Read [How the matching engine is tested](writeup.md) first. It explains the ideas behind the project and the bugs they
found, and it needs no background.

## Understand the system

| Document | What it covers |
|---|---|
| [Features](features.md) | Everything Sequitur does, with one command that shows each feature |
| [Architecture](architecture.md) | The components, how an order travels through them, and where the code is |
| [Design](design.md) | Data structures and their complexity, the determinism argument, trade-offs |
| [Crash recovery](crash-recovery.md) | What happens after a crash or a damaged file, and the simulator that tests it |
| [Limitations](limitations.md) | What Sequitur does not do, and what has not been tried |

## Check that it is right

| Document | What it covers |
|---|---|
| [Testing](testing.md) | How each part is checked, and how to run the checks |
| [Specification](../SPEC.md) | Every rule and invariant, each with the test that checks it |
| [Bug diary](../BUG_DIARY.md) | Real bugs and planted ones: the smallest example, the cause and the fix |
| [The second engine in OCaml](ocaml.md) | The same rules in another language, compared byte for byte |
| [TLA+ models](tla.md) | Recovery, matching, amendments and replication, checked exhaustively within small bounds |
| [Mutation testing notes](mutation-notes.md) | Every surviving mutant, with the reason why it may stay |

## Run a server

| Document | What it covers |
|---|---|
| [Operations](operations.md) | Starting a server, how it works, and putting it on the internet |
| [Stopping a market](halt.md) | Halting, mass cancels, disabling a trader, cancel on disconnect |
| [Monitoring](monitoring.md) | Health checks, Prometheus metrics, example alerts |
| [Security](security.md) | Who can do what, client limits, passwords, secrets |
| [Storage](storage.md) | The files of a market, and what to do if it does not open |
| [Three machines](cluster.md) | Replication: what it promises, how it works, the operator's guide |

## Work on the code

| Document | What it covers |
|---|---|
| [Development](development.md) | Prerequisites, commands, benchmarks, the web app, CI |
| [Real market data](market-data.md) | Replaying NASDAQ data in the LOBSTER format |
| [Design decisions](../DECISIONS.md) | Why things are the way they are. References like D43 point here |
| [The first three-machine design](three-machines.md) | An earlier design and its model, kept for its rules and counterexamples |
