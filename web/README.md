# Sequitur web app

A browser front end for the engine in `../src`. It imports the engine, order book, feed and replay code directly; nothing is reimplemented.

- **Sign in**: name only, no password. The name labels your orders.
- **Trade**: if the page comes from the server (`npm run serve` in the main folder), this is the server's market, shared with everybody who is connected, and the page keeps a replica of it (`src/exchange/remote.ts`). Otherwise the tab has an exchange of its own: it starts from `examples/sample.ndjson`, then every order, amend, cancel and phase change is a new event. The book is rebuilt from the public market-data feed; the queue at a price is the engine's own view. An amend names the whole quantity of the order, with what it has filled, and the page sends only what you have changed in the form. The page also shows the market phase with the closing auction, and the positions of every trader. Below your orders is a button that cancels all of them. Whoever has opened the operator's link can halt the market, let it go on, and cancel the orders of one trader or of everybody (`src/components/Halt.tsx`); in a tab with an exchange of its own that is you. If the server does not answer, the page sends the same command again, says what is known about it, and never makes two orders of one click.
- **Replay & verify**: step through the sample log, see the book and state hash at any seq, and verify every checkpoint against `examples/sample.checkpoints.ndjson`. You can also load your own log and checkpoint files.
- **Crash test**: the simulator of `npm run sim`, step by step, with the simulated disk after every step. One fix in recovery can be undone to see the bug come back.
- **Real data**: the comparison of `npm run lobster`, row by row, with the hand-written example or with two real LOBSTER files that you choose.

## Run

```
cd web
npm install
npm run dev
```

Other scripts: `npm run build` (static site in `web/dist`), `npm run build:single` (the whole app in one HTML file, in `web/dist/single`), `npm run typecheck`.

## How the engine runs in the browser

The engine uses two Node built-ins. `vite.config.ts` points them at small browser versions in `src/shims`:

- `node:crypto`: only `createHash("sha256")` for the state hash. The browser version hashes the same bytes, so hashes match the CLI.
- `node:fs`: only used by the log-file helpers, which the web app never calls. The stand-ins throw if called.
