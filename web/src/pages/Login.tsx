import { useState, type FormEvent } from "react";
import { HAS_PASSWORD } from "../../../src/server/protocol.js";
import { Icon } from "../components/Bits.js";
import { signIn, type Accounts, type Invitation } from "../exchange/remote.js";

type Props = {
  readonly server: Accounts | undefined; // undefined: there is none, and the market is in this tab
  readonly refused: string | undefined; // why the server did not take the last name
  readonly lastName: string | undefined;
  readonly invited: Invitation | undefined;
  readonly onEnter: (trader: string) => void;
};

const NAME_RULE = /^[A-Za-z0-9 _-]{2,24}$/;
type Way = "name" | "login" | "register";
const WAYS: readonly (readonly [Way, string])[] = [
  ["name", "Just a name"],
  ["login", "Sign in"],
  ["register", "New account"],
];

const HIDDEN = "The others see your orders under a number that you get here, not under your name; only the operator knows whose it is.";
const SHARED: Record<Way, string> = {
  name: `This is one market for everybody on this server. A name is enough, and this browser remembers that it is yours. ${HIDDEN}`,
  login: "With your name and your password you can come back on any computer. If you have lost the password, ask the operator of this server.",
  register: `A few words that only you would put together are easy to remember and hard to guess. ${HIDDEN}`,
};

// In a tab of its own a name is enough: it tags the orders this trader places, so the UI can show "yours" and let you cancel them. On a server the first one
// who takes a name keeps it, and his orders have a pseudonym (src/server/names.ts). With a password he can come back to it on any computer (D95).
export function Login({ server, refused, lastName, invited, onEnter }: Props) {
  const [name, setName] = useState(lastName ?? "");
  const [password, setPassword] = useState("");
  const [shows, setShows] = useState(false);
  const [error, setError] = useState<string | undefined>(refused);
  const [isSending, setIsSending] = useState(false);
  const shared = server !== undefined;
  const ways = server?.passwords === true ? WAYS.filter(([way]) => way !== "register" || server.newNames !== "operator") : [];
  const [chosen, setChosen] = useState<Way | undefined>(refused?.endsWith(HAS_PASSWORD) === true ? "login" : undefined);
  const way = ways.length === 0 ? "name" : (chosen ?? (server?.newNames === "open" ? "name" : "login"));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!NAME_RULE.test(trimmed)) {
      setError("Use 2–24 letters, digits, spaces, - or _.");
      return;
    }
    if (trimmed === "legacy") {
      setError("\"legacy\" is reserved for orders from old logs. Pick another name.");
      return;
    }
    if (way === "name") return onEnter(trimmed);
    setIsSending(true);
    const r = await signIn(way, trimmed, password);
    setIsSending(false);
    if (r.ok) onEnter(r.value);
    else setError(r.error);
  };

  return (
    <main className="login">
      <section className="login-hero" aria-label="About Sequitur">
        <div className="brand">
          {Icon.logo}
          <span>Sequitur</span>
        </div>
        <div className="hero-copy">
          <h1>
            Every trade,
            <br />
            replayable.
          </h1>
          <p>
            {shared
              ? "A limit order book and matching engine. Trade live with everybody on this server; your browser replays the server's log and checks that every state hash comes out the same."
              : "A limit order book and matching engine that runs in your browser. Place orders, watch them match by price-time priority, then replay the whole log and check that every state hash comes out the same."}
          </p>
        </div>
        <div className="hero-book" aria-hidden="true">
          {[
            ["105", 54, "ask"],
            ["104", 100, "ask"],
            ["102", 18, "ask"],
            ["101", 66, "ask"],
            ["100", 26, "ask"],
            ["98", 18, "bid"],
            ["96", 34, "bid"],
            ["95", 62, "bid"],
          ].map(([p, wPct, side], i) => (
            <div key={p} className={`hero-row ${side}`} style={{ animationDelay: `${i * 0.35}s` }}>
              <span>{p}</span>
              <span className="hero-bar">
                <span style={{ width: `${wPct}%` }} />
              </span>
            </div>
          ))}
        </div>
        <ul className="hero-points">
          <li>
            <strong>Price-time priority</strong>
            <span>Best price first, then oldest order first</span>
          </li>
          <li>
            <strong>Event-sourced</strong>
            <span>Every command is sequenced and logged</span>
          </li>
          <li>
            <strong>Verified replay</strong>
            <span>SHA-256 state hash at every checkpoint</span>
          </li>
        </ul>
      </section>

      <section className="login-panel" aria-label="Sign in">
        <form className="login-card" onSubmit={submit} noValidate>
          <h2>Enter the trading floor</h2>
          <p className="muted">{shared ? SHARED[way] : "No account needed. Your name labels the orders you place in this session."}</p>
          {invited !== undefined && (
            <button
              type="button"
              className="btn primary block"
              onClick={() => {
                invited.accept();
                onEnter(invited.name);
              }}
            >
              Enter as {invited.name}
            </button>
          )}
          {ways.length > 0 && (
            <div className={`segmented ${ways.length === 3 ? "three" : "two"}`} role="group" aria-label="How to enter">
              {ways.map(([w, text]) => (
                <button
                  key={w}
                  type="button"
                  className={way === w ? "on" : ""}
                  aria-pressed={way === w}
                  onClick={() => {
                    setChosen(w);
                    setError(undefined);
                  }}
                >
                  {text}
                </button>
              ))}
            </div>
          )}
          <label className="field">
            <span>Trader name</span>
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(undefined);
              }}
              placeholder="e.g. Vikram"
              name="username"
              autoComplete={way === "name" ? "nickname" : "username"}
              aria-invalid={error !== undefined && way === "name"}
              aria-describedby={error ? "name-error" : undefined}
              autoFocus
            />
          </label>
          {way !== "name" && (
            <>
              <label className="field">
                <span>{way === "register" ? "Password, 15 characters or more" : "Password"}</span>
                <input
                  type={shows ? "text" : "password"}
                  name="password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setError(undefined);
                  }}
                  autoComplete={way === "register" ? "new-password" : "current-password"}
                  aria-invalid={error !== undefined}
                  aria-describedby={error ? "name-error" : undefined}
                />
              </label>
              <label className="check">
                <input type="checkbox" checked={shows} onChange={(e) => setShows(e.target.checked)} />
                Show what I type
              </label>
            </>
          )}
          {error && (
            <p id="name-error" className="field-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn primary block" disabled={isSending}>
            {isSending ? "One moment" : { name: "Enter", login: "Sign in", register: "Make the account" }[way]}
          </button>
          {(server === undefined || server.newNames === "open") && (
            <>
              <div className="or">
                <span>or</span>
              </div>
              <button type="button" className="btn ghost block" onClick={() => onEnter(shared ? `Guest ${Math.floor(1000 + Math.random() * 9000)}` : "Guest")}>
                Continue as guest
              </button>
            </>
          )}
        </form>
      </section>
    </main>
  );
}
