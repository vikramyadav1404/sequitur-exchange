# Mutation testing summary

Command: `npm run test:mutation` (Stryker 10.2.0, Vitest runner, `perTest` coverage, no TypeScript checker - D25).
Mutated: `src/book`, `src/engine`, `src/log`, `src/replay`, `src/marketdata`. The full HTML report is
written to `reports/mutation/` (gitignored). Every mutant that is not killed is explained in
`docs/mutation-notes.md` (all remaining ones are equivalent or unreachable guards).

| File | Killed | Timed out | Survived | No coverage |
|---|---|---|---|---|
| `src/book/lifecycle.ts` | 43 | 0 | 0 | 0 |
| `src/book/orderBook.ts` | 189 | 6 | 9 | 2 |
| `src/book/render.ts` | 25 | 0 | 0 | 0 |
| `src/engine/engine.ts` | 16 | 0 | 1 | 1 |
| `src/log/eventLog.ts` | 262 | 0 | 6 | 1 |
| `src/marketdata/client.ts` | 43 | 0 | 0 | 0 |
| `src/marketdata/feed.ts` | 40 | 0 | 2 | 1 |
| `src/replay/replay.ts` | 58 | 0 | 1 | 0 |
| **all** | 676 | 6 | 19 | 5 |

Timed-out mutants count as detected (the mutant made a loop never end, e.g. the matching loop).
