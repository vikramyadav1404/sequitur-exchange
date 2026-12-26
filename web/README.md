# Sequitur web app

A browser front end (React and Vite) for the engine in `../src`. It imports the engine, order book, feed and replay code directly; nothing is reimplemented.

[The web app](../docs/development.md#the-web-app) describes every tab. In short:

- **Sign in**: a trader name, which labels your orders. On a server it can also be an account with a password.
- **Trade**: if the page comes from the server (`npm run serve` in the main folder), this is the server's market, shared with everybody who is connected, and the page keeps a replica of it (`src/exchange/remote.ts`). Otherwise the tab has an exchange of its own: it starts from `examples/sample.ndjson`, and every order, amend, cancel and phase change is a new event.
  - The book is rebuilt from the public market-data feed. The queue at a price is the engine's own view.
  - An amend names the total quantity of the order, including what has filled, and the page sends only what you changed in the form.
  - If the server does not answer, the page sends the same command again, says what is known about it, and never makes two orders of one click.
  - Below your orders there is a button that cancels all of them. Whoever has opened the operator's link can halt and resume the market, cancel the orders of one trader or of everybody, and disable a trader (`src/components/Halt.tsx`). In a tab with an exchange of its own, that is you.
- **Replay & verify**: step through the sample log, see the book and the state hash at any sequence number, and verify every checkpoint against `examples/sample.checkpoints.ndjson`. You can also load your own log and checkpoint files.
- **Crash test**: the simulator of `npm run sim`, step by step, with the simulated disk after every step. You can undo one fix in recovery and watch the bug come back.
- **Real data**: the comparison of `npm run lobster`, row by row, with the hand-written example or with two real LOBSTER files that you choose.

## Run it

```bash
cd web
npm install
npm run dev
```

Other scripts: `npm run build` (static site in `web/dist`), `npm run build:single` (the whole app in one HTML file, in `web/dist/single`), and `npm run typecheck`.

## How the engine runs in the browser

The engine uses two of Node's built-in modules. `vite.config.ts` replaces them with small browser versions in `src/shims`:

- `node:crypto`: only `createHash("sha256")`, for the state hash. The browser version hashes the same bytes, so hashes match those of the command line.
- `node:fs`: only used by the log-file helpers, which the web app never calls. The stand-ins throw if they are called.
