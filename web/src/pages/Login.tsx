import { useState, type FormEvent } from "react";
import { Icon } from "../components/Bits.js";

type Props = {
  readonly shared: boolean; // is there a server, with one market for everybody?
  readonly refused: string | undefined; // why the server did not take the last name
  readonly onEnter: (trader: string) => void;
};

const NAME_RULE = /^[A-Za-z0-9 _-]{2,24}$/;

// Name-only sign-in, no password. In a tab of its own the name tags the orders this trader places, so the UI can show "yours" and let you
// cancel them. On a server the first one who takes a name keeps it, and his orders have a pseudonym (src/server/names.ts).
export function Login({ shared, refused, onEnter }: Props) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | undefined>(refused);

  const submit = (e: FormEvent) => {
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
    onEnter(trimmed);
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
          <p className="muted">
            {shared
              ? "No account needed. This is one market for everybody on this server. The others see your orders under a number that you get here, not under your name; only the operator knows whose it is."
              : "No account needed. Your name labels the orders you place in this session."}
          </p>
          <label className="field">
            <span>Trader name</span>
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(undefined);
              }}
              placeholder="e.g. Vikram"
              autoComplete="nickname"
              aria-invalid={error !== undefined}
              aria-describedby={error ? "name-error" : undefined}
              autoFocus
            />
          </label>
          {error && (
            <p id="name-error" className="field-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn primary block">
            Enter
          </button>
          <div className="or">
            <span>or</span>
          </div>
          <button type="button" className="btn ghost block" onClick={() => onEnter(shared ? `Guest ${Math.floor(1000 + Math.random() * 9000)}` : "Guest")}>
            Continue as guest
          </button>
        </form>
      </section>
    </main>
  );
}
