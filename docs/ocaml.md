# The engine in OCaml

`ocaml/` contains the matching engine a second time, in another language: both order books, the risk gate, the
trading phases, the auction and the log reader. It replays the same logs, and everything it prints is compared
byte for byte with the TypeScript engine. It was written from the rules, in the way one would write them in
OCaml, so the same mistake is unlikely to be in both.

## Run it

You need [opam](https://opam.ocaml.org/doc/Install.html), the OCaml package manager. On Windows, use it inside WSL.

```bash
opam switch create sequitur 5.2.1              # once: the pinned compiler
eval $(opam env --switch=sequitur)
opam install ./ocaml --deps-only               # once: dune, ppx_expect and digestif in pinned versions

npm run ocaml:test                             # build it and run its own tests
npm run ocaml:diff                             # the sample log and 200 random logs through both engines
npm run ocaml:diff -- --logs 5000 --seed 1000  # other logs
npm run ocaml:diff -- examples/sample.ndjson   # one log
npm run ocaml:mutants                          # change the OCaml code in many small ways: does a test notice?
```

The versions are in `ocaml/dune-project`. CI builds the engine, runs its tests and compares random logs on every
push.

## Where things are

| TypeScript | OCaml | What it contains |
|---|---|---|
| `src/domain/types.ts` | `core/types.ml` | prices, quantities, ids, commands, outputs |
| `src/domain/book.ts` | `core/book_intf.ml` | what the engine needs from a book |
| `src/reference/referenceBook.ts` | `core/reference_book.ml` | one list, sorted again for every match |
| `src/book/orderBook.ts` | `core/order_book.ml` | the real book |
| `src/risk/riskGate.ts` | `core/risk.ml` | limits, positions, last trade price |
| `src/auction/phase.ts` | `core/phase.ml` | phases, price band, random close |
| `src/auction/uncross.ts`, `src/reference/referenceAuction.ts` | `core/uncross.ml`, `core/reference_uncross.ml` | the auction price and who trades |
| `src/engine/engine.ts` | `core/engine.ml` | one step: phase, risk gate, book or auction |
| `src/replay/canonical.ts`, `canonicalState` in `src/replay/replay.ts` | `core/canonical.ml` | outputs and state as text |
| `src/log/eventLog.ts`, `src/log/crc32.ts` | `log/event_log.ml`, `log/json.ml`, `log/crc32.ml` | reads log versions 1, 2 and 3 |
| `src/cli/replay.ts` | `bin/replay.ml` | the only part that reads files and prints |
| `test/stories`, `test/risk`, `test/auction` | `test/*.ml` | the same stories as expect tests |

Not in OCaml: writing logs, snapshots and recovery, the L2 and L3 feeds, positions with PnL, the tick ladder and
the simulator. `PartiallyFilled` is missing too: how much of a resting order was filled before is only needed
for snapshots.

`Engine.Make` is a functor: a function from modules to a module. It builds an engine from any book and any
uncross. `Engine.Real` and `Engine.Reference` are the same steps around different parts.

## The real book is a tree that never changes

The TypeScript book changes its lists and maps in place. The OCaml book is a value: a balanced tree per side,
sorted by price and then arrival, and a function like `apply` returns a new book. The new one shares all unchanged
branches with the old one, so this costs O(log R) per order and not a copy (R = resting orders). In return:

- The best order is the first one in the tree. There are no price levels that could be empty or have a wrong
  total; levels are only made when the state is printed.
- The old state stays valid. `step` is pure without the copy that `step` needs in TypeScript.
- The reference book tries a fill-or-kill order by matching it. If not everything filled, it returns the old
  book: nothing has to be undone.

## What OCaml makes impossible that TypeScript only checks

| Mistake | TypeScript | OCaml |
|---|---|---|
| A price used as a quantity, or a number nobody checked | brands on numbers; a cast (`as Price`) gets around them, and the books use casts after calculations | three abstract types: outside `types.ml` only `of_int` and `of_int_exn` make one, and both check it |
| A resting order with 0 lots | whoever subtracts must remember to remove the order; an invariant checks it after every generated command | `Qty.sub` returns `None` when nothing is left, so every caller has to say what happens then. A quantity of 0 does not exist |
| An empty price level, or a level with a wrong total | invariants V2 and V7 | there is no such structure |
| A step that changes the old state | `step` copies the book; a property compares the state before and after | all states are immutable, and mutable containers are hidden from the core |
| A clock, randomness or a file inside the core | `test/purity.test.ts` searches the sources for names like `Date.now` | `prelude/prelude.ml` hides them. `print_endline` or `Sys.time` in `core/` does not compile |
| A change of phase without the data of the phase before | a table says what is allowed; then the code checks again and throws "unreachable" | one `match` on (phase, change) both allows a change and hands over its data |
| A mass cancel that says neither whose orders nor "everybody" | two types of command with one name, and the reader refuses what is in between | `whose` is `Orders_of of Participant.t` or `Everybodys`: there is no third case |
| An amend with neither a price nor a quantity | the type allows it, the reader refuses it | the type has three cases: new price, new quantity, or both |
| What should be left of an order, read as the whole order | two fields with different names (D87); whoever uses one has to know which it is | the quantity of an amend is `Whole of Qty.t` or `Left of Qty.t`: nobody gets the number without its meaning |
| A command or an output that a `switch` forgets | every `switch` must end in `assertNever` | the compiler refuses it. In the core also a wildcard that would hide a new case is an error |
| The time of an event, or the sender's ref, deciding something | a comment says that the engine must not use them | the reader checks them and leaves them out: the engine never gets them |

## How the engines are compared

`npm run ocaml:diff` runs a log through the TypeScript engine, the OCaml engine with the real book and the OCaml
engine with the reference book. All three must print the same lines (`src/replay/canonical.ts`): the outputs of
every event, the state hash after every event, the whole state at the end, and how many bytes of the log were
valid.

- **The sample log**: all checkpoints in `examples/sample.checkpoints.ndjson` must come out as well.
- **Random logs** (`src/sim/logText.ts`): one seed gives one log with every type of command, risk limits and whole
  auctions; with small numbers, or with prices and quantities close to 2^53; with records of version 1, 2 and 3;
  some spelled in an unusual way (`1.0`, `10e-1`, `"\u0042uy"`, other field order).
- **Another mix** (`src/sim/marketMix.ts`, D71): limits that are lowered in the middle, few or many traders, narrow and wide books.
- **Orders that are changed while they are filled** (`src/sim/amendMix.ts`, D87): large orders, many small ones that trade with them, and amends of both kinds.
  There is also one order that has filled more than a number can hold.
- **Halts and mass cancels** (`src/sim/haltMix.ts`, D88): in every phase, a halt often just when the auction would close, and commands of all kinds in between.
- **Disabled traders** (the same with `disables`, D92): the same markets, in which the operator disables traders and enables them again.
- **Damage**: half of the random logs are cut off, have a flipped bit, a wrong value, a field that is written
  twice, or records that are missing, repeated or swapped. Both engines must stop at the same byte.

If there is a difference, it prints the first line that is not the same, and a short list of commands that still shows it.
It finds that list by dropping commands for as long as the engines disagree.

**JSON**: `log/json.ml` is written by hand, although there is a well-known library (yojson). The library also reads
comments, `NaN` and field names without quotes, and it refuses some numbers that JavaScript accepts, so the two
engines would have stopped at different records of a damaged log.

## What the port found

- **B8**: an auction with valid but very large orders crashed the TypeScript engine. The total quantity was above
  2^53 - 1, where JavaScript numbers are rounded, and the pairing of orders counted down from that total.
- **B9**: for reference prices above about 4.5 * 10^13 the price band could be off by one tick, for the same reason.

Both are fixed; see [BUG_DIARY.md](../BUG_DIARY.md). One difference is left on purpose: a **total** above 2^53 - 1
(the volume that an auction reports) is rounded in TypeScript and exact in OCaml, whose whole numbers go up to
2^62 - 1. Prices and trades are the same there too (B28). The random logs stay below that limit.

## Tests

- `ocaml/test/*_stories.ml` are the TypeScript stories as expect tests: the text after `[%expect` is what the test
  prints. `test/ocaml.test.ts` (part of `npm test`; it needs no OCaml) checks that every story exists in both
  languages with the same commands and the same text.
- The other files in `ocaml/test` cover the log reader, the phase table, the random numbers and the price band.
- `npm run ocaml:mutants` makes one small change at a time in a copy of the engine and runs the random logs and the
  tests on it. The changes that nobody notices are explained in [mutation-notes.md](mutation-notes.md).
