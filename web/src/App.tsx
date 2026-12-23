import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Icon } from "./components/Bits.js";
import { findServer, join, operatorKey, RemoteSession } from "./exchange/remote.js";
import { LiveSession, loadSampleCheckpoints, loadSampleEvents, type MarketView } from "./exchange/session.js";
import { CrashTest } from "./pages/CrashTest.js";
import { Login } from "./pages/Login.js";
import { RealData } from "./pages/RealData.js";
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

type Tab = "trade" | "replay" | "crash" | "real";
const TABS: readonly (readonly [Tab, string])[] = [
  ["trade", "Trade"],
  ["replay", "Replay & verify"],
  ["crash", "Crash test"],
  ["real", "Real data"],
];

/** The server's market for this trader. Starts again with an empty copy if the old one can't go on. */
function useRemoteSession(trader: string | undefined, onRefused: (why: string) => void): RemoteSession | undefined {
  const [session, setSession] = useState<RemoteSession | undefined>();
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (trader === undefined) return;
    const stop = new AbortController();
    void join(trader).then((r) => {
      if (stop.signal.aborted) return;
      if (!r.ok) return onRefused(r.error);
      const next = new RemoteSession(r.value, operatorKey(), () => setRound((n) => n + 1));
      setSession(next);
      return next.follow(stop.signal);
    });
    return () => {
      stop.abort();
      setSession(undefined);
    };
  }, [trader, round]);
  return session;
}

/** Where the market is, and if this page is up to date with it. */
function MarketStatus({ session }: { session: MarketView }) {
  useSyncExternalStore(session.subscribe, session.version);
  if (!(session instanceof RemoteSession)) return <span className="market-status" title="There is no server behind this page">only in this tab</span>;
  const { connection, behind, online } = session;
  const text = connection === "lost" ? "connection lost, trying again" : connection === "connecting" ? "connecting" : behind > 0 ? `catching up, ${behind} events to go` : `live, ${online} online`;
  return (
    <span className={`market-status ${connection === "live" ? "ok" : "wait"}`} role="status">
      <span className="market-dot" aria-hidden="true" />
      {text}
    </span>
  );
}

export function App() {
  const [trader, setTrader] = useState<string | undefined>(readTrader);
  const [tab, setTab] = useState<Tab>("trade");
  const [refused, setRefused] = useState<string | undefined>();
  const sampleEvents = useMemo(loadSampleEvents, []);
  const sampleCheckpoints = useMemo(loadSampleCheckpoints, []);
  const [shared, setShared] = useState<boolean | undefined>(); // undefined: not known yet
  useEffect(() => void findServer().then(setShared), []);

  const enter = (name: string | undefined, why?: string) => {
    writeTrader(name);
    setTrader(name);
    setRefused(why);
  };
  // Without a server there is one exchange per tab, started from the sample log so the book has liquidity.
  const own = useMemo(() => (shared === false ? new LiveSession(sampleEvents) : undefined), [shared, sampleEvents]);
  const remote = useRemoteSession(shared === true ? trader : undefined, (why) => enter(undefined, why));
  const session = own ?? remote;

  if (trader === undefined) return <Login shared={shared === true} refused={refused} onEnter={enter} />;
  if (shared === undefined) return null; // for a moment, until it is known which market this trader is in

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          {Icon.logo}
          <span>Sequitur</span>
        </div>
        <nav className="tabs" aria-label="Views">
          {TABS.map(([t, name]) => (
            <button key={t} type="button" className={tab === t ? "on" : ""} aria-current={tab === t ? "page" : undefined} onClick={() => setTab(t)}>
              {name}
            </button>
          ))}
        </nav>
        <div className="user">
          {session && <MarketStatus session={session} />}
          <span className="avatar" aria-hidden="true">
            {trader.slice(0, 1).toUpperCase()}
          </span>
          <span className="user-name">{trader}</span>
          <button
            type="button"
            className="btn small ghost"
            onClick={() => enter(undefined)}
          >
            Sign out
          </button>
        </div>
      </header>
      <main>
        {tab === "trade" && session && <Trade session={session} trader={trader} sampleCheckpoints={sampleCheckpoints} />}
        {tab === "replay" && <Replay sampleEvents={sampleEvents} sampleCheckpoints={sampleCheckpoints} />}
        {tab === "crash" && <CrashTest />}
        {tab === "real" && <RealData />}
      </main>
    </div>
  );
}
