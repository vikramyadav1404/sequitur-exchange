import { useMemo, useState } from "react";
import { Icon } from "./components/Bits.js";
import { LiveSession, loadSampleCheckpoints, loadSampleEvents } from "./exchange/session.js";
import { Login } from "./pages/Login.js";
import { Replay } from "./pages/Replay.js";
import { Trade } from "./pages/Trade.js";

const TRADER_KEY = "sequitur.trader";

// sessionStorage can be missing or blocked (private mode, sandboxed frames); the app works without it.
function readTrader(): string | undefined {
  try {
    return sessionStorage.getItem(TRADER_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}
function writeTrader(name: string | undefined): void {
  try {
    if (name === undefined) sessionStorage.removeItem(TRADER_KEY);
    else sessionStorage.setItem(TRADER_KEY, name);
  } catch {
    // keep the name in memory only
  }
}

type Tab = "trade" | "replay";

export function App() {
  const [trader, setTrader] = useState<string | undefined>(readTrader);
  const [tab, setTab] = useState<Tab>("trade");
  const sampleEvents = useMemo(loadSampleEvents, []);
  const sampleCheckpoints = useMemo(loadSampleCheckpoints, []);
  // One live exchange per tab, started from the sample log so the book has liquidity.
  const session = useMemo(() => new LiveSession(sampleEvents), [sampleEvents]);

  if (trader === undefined) {
    return (
      <Login
        onEnter={(name) => {
          writeTrader(name);
          setTrader(name);
        }}
      />
    );
  }

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          {Icon.logo}
          <span>Sequitur</span>
        </div>
        <nav className="tabs" aria-label="Views">
          <button type="button" className={tab === "trade" ? "on" : ""} aria-current={tab === "trade" ? "page" : undefined} onClick={() => setTab("trade")}>
            Trade
          </button>
          <button type="button" className={tab === "replay" ? "on" : ""} aria-current={tab === "replay" ? "page" : undefined} onClick={() => setTab("replay")}>
            Replay &amp; verify
          </button>
        </nav>
        <div className="user">
          <span className="avatar" aria-hidden="true">
            {trader.slice(0, 1).toUpperCase()}
          </span>
          <span className="user-name">{trader}</span>
          <button
            type="button"
            className="btn small ghost"
            onClick={() => {
              writeTrader(undefined);
              setTrader(undefined);
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main>
        {tab === "trade" ? (
          <Trade session={session} trader={trader} sampleCheckpoints={sampleCheckpoints} />
        ) : (
          <Replay sampleEvents={sampleEvents} sampleCheckpoints={sampleCheckpoints} />
        )}
      </main>
    </div>
  );
}
