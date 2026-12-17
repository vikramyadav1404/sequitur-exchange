# Sequitur web demo

A browser front end for the engine in `../src`. It imports the engine, order book, feed and replay code directly; nothing is reimplemented.

- **Sign in**: demo access with a trader name only. There is no server and no password; the name just tags the orders you place in this tab.
- **Trade**: the exchange starts from `examples/sample.ndjson`, then you place limit, market and IOC orders as new events. The book is rebuilt from the public market-data feed; the queue at a price is the engine's own view.
- **Replay & verify**: step through the sample log, see the book and state hash at any seq, and verify every checkpoint against `examples/sample.checkpoints.ndjson`. You can also load your own log and checkpoint files.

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
