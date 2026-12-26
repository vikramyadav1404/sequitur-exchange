import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "./components/Bits.js";
import { Password } from "./components/Password.js";
import { findServer, invitation, join, operatorKey, RemoteSession, type Accounts, type Given } from "./exchange/remote.js";
import { LiveSession, loadSampleCheckpoints, loadSampleEvents, type MarketView } from "./exchange/session.js";
import { CrashTest } from "./pages/CrashTest.js";
import { Login } from "./pages/Login.js";
import { RealData } from "./pages/RealData.js";
import { Replay } from "./pages/Replay.js";
import { Trade } from "./pages/Trade.js";

const TRADER_KEY = "sequitur.trader";
const INVITED = invitation(); // before anything is shown, so that the token does not stay in the address bar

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

type Remote = { readonly session: RemoteSession | undefined; readonly stuck: string | undefined; readonly loadAll: () => void };

/**
 * The server's market for this trader. If the copy can't go on, a new one starts with an empty market. If that one stops at
 * the same event, trying again would not help: `stuck` says why (D60).
 */
function useRemoteSession(trader: string | undefined, onRefused: (why: string) => void): Remote {
  const [session, setSession] = useState<RemoteSession | undefined>();
  const [stuck, setStuck] = useState<string | undefined>();
  const [round, setRound] = useState(0);
  const stoppedAt = useRef<number | undefined>(undefined);
  const compareWith = useRef<{ readonly trader: string; readonly given: Given } | undefined>(undefined);
  useEffect(() => {
    if (trader === undefined) return;
    const stop = new AbortController();
    const broken = (why: string, event?: number) => {
      if (event !== undefined && event === stoppedAt.current) return setStuck(why);
      stoppedAt.current = event;
      setRound((n) => n + 1);
    };
    void join(trader).then((r) => {
      if (stop.signal.aborted) return;
      if (!r.ok) return onRefused(r.error);
      const next = new RemoteSession(r.value, operatorKey(), broken, () => onRefused("You were signed out. Somebody has used this name on another computer, or has signed out everywhere."), compareWith.current?.trader === trader ? compareWith.current.given : undefined);
      setSession(next);
      return next.follow(stop.signal);
    });
    return () => {
      stop.abort();
      setSession(undefined);
    };
  }, [trader, round]);
  /** Begin again with the first event, and compare the state that the server has given with the one that the log gives. */
  const loadAll = () => {
    if (trader === undefined || session?.given === undefined) return;
    compareWith.current = { trader, given: session.given };
    setRound((n) => n + 1);
  };
  return { session, stuck, loadAll };
}

function Stuck({ why }: { why: string }) {
  return (
    <div className="page">
      <section className="panel stuck" role="alert">
        <h2>This page can't go on</h2>
        <p>Its copy of the market stopped: {why}.</p>
        <p className="muted">Maybe the server has been updated since this page was loaded. Your orders are on the server, not in this page.</p>
        <button type="button" className="btn primary" onClick={() => location.reload()}>
          Load this page again
        </button>
      </section>
    </div>
  );
}

/** Where the market is, and if this page is up to date with it. */
function MarketStatus({ session }: { session: MarketView }) {
  useSyncExternalStore(session.subscribe, session.version);
  if (!(session instanceof RemoteSession)) return <span className="market-status" title="There is no server behind this page">only in this tab</span>;
  const { connection, behind, online } = session;
  const text = {
    connecting: "connecting",
    lost: "connection lost, trying again",
    stopped: "stopped",
    live: behind > 0 ? `catching up, ${behind} events to go` : `live, ${online} online`,
  }[connection];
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
  const [elsewhere, setElsewhere] = useState<string | undefined>(); // what has become of "sign out elsewhere"
  const sampleEvents = useMemo(loadSampleEvents, []);
  const sampleCheckpoints = useMemo(loadSampleCheckpoints, []);
  const [invited, setInvited] = useState(INVITED);
  const [lastName, setLastName] = useState<string | undefined>();
  const [server, setServer] = useState<Accounts | false | undefined>(); // undefined: not known yet
  useEffect(() => void findServer().then(setServer), []);
  const shared = server === undefined ? undefined : server !== false;

  // Another view begins at its top, and not where the last one was scrolled to. The sign-in page is left alone: there the browser goes to the name field.
  useLayoutEffect(() => {
    if (trader !== undefined) window.scrollTo(0, 0);
  }, [trader, tab]);

  const enter = (name: string | undefined, why?: string) => {
    setInvited(undefined);
    if (name !== undefined) setLastName(name);
    writeTrader(name);
    setTrader(name);
    setRefused(why);
    setElsewhere(undefined);
  };
  // Without a server there is one exchange per tab, started from the sample log so the book has liquidity.
  const own = useMemo(() => (shared === false ? new LiveSession(sampleEvents) : undefined), [shared, sampleEvents]);
  const remote = useRemoteSession(shared === true ? trader : undefined, (why) => enter(undefined, why));
  const session = own ?? remote.session;
  const me = session instanceof RemoteSession ? session.me : trader; // on a server a pseudonym stands in the log, not the name (D91)

  if (trader === undefined || invited !== undefined) return <Login server={server === false ? undefined : server} refused={refused} lastName={refused === undefined ? undefined : lastName} invited={invited} onEnter={enter} />;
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
          {me !== undefined && me !== trader && (
            <span className="muted small mono" title="The others see this in place of your name">
              {me}
            </span>
          )}
          <button
            type="button"
            className="btn small ghost"
            onClick={() => {
              if (session instanceof RemoteSession) session.leaveBrowser();
              enter(undefined);
            }}
          >
            Sign out
          </button>
          {session instanceof RemoteSession && (server as Accounts).passwords && <Password session={session} />}
          {session instanceof RemoteSession && (
            <button
              type="button"
              className="btn small ghost"
              title={session.hasPassword ? "All other browsers with this name have to sign in again" : "All other browsers with this name have to sign in again, and only this one can"}
              onClick={() => void session.signOutElsewhere().then((r) => setElsewhere(r.ok ? "Done" : r.error))}
            >
              {elsewhere ?? "Sign out elsewhere"}
            </button>
          )}
        </div>
      </header>
      <main>
        {tab === "trade" && remote.stuck !== undefined && <Stuck why={remote.stuck} />}
        {tab === "trade" && remote.stuck === undefined && session && me !== undefined && <Trade session={session} trader={me} sampleCheckpoints={sampleCheckpoints} onLoadAll={remote.loadAll} />}
        {tab === "replay" && <Replay sampleEvents={sampleEvents} sampleCheckpoints={sampleCheckpoints} />}
        {tab === "crash" && <CrashTest />}
        {tab === "real" && <RealData />}
      </main>
    </div>
  );
}
