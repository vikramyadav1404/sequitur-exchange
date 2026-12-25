import type { ReactNode } from "react";
import type { Trade } from "../../../src/marketdata/feed.js";
import type { Output } from "../../../src/domain/types.js";
import { describeOutput } from "../exchange/session.js";
import { shortened } from "../exchange/stop.js";

export function Panel({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`panel${className ? ` ${className}` : ""}`} aria-label={title}>
      <header className="panel-head">
        <h2>{title}</h2>
        {aside !== undefined && <div className="panel-aside">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

export function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: "bid" | "ask" | "ok" | "bad" }) {
  return (
    <div className={`stat${tone ? ` ${tone}` : ""}`}>
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
    </div>
  );
}

export function TradesTape({ trades, rows = 10, empty = "No trades yet." }: { trades: readonly Trade[]; rows?: number; empty?: string }) {
  const shown = trades.slice(-rows).reverse();
  if (shown.length === 0) return <p className="muted">{empty}</p>;
  return (
    <table className="table">
      <thead>
        <tr>
          <th scope="col">Event</th>
          <th scope="col">Price</th>
          <th scope="col">Qty</th>
          <th scope="col">Aggressor</th>
        </tr>
      </thead>
      <tbody>
        {shown.map((t) => (
          <tr key={t.seq}>
            <td className="muted">{t.eventSeq}</td>
            <td>{t.price}</td>
            <td>{t.qty}</td>
            <td className={t.aggressorSide === "Buy" ? "bid-text" : t.aggressorSide === "Sell" ? "ask-text" : "muted"}>{t.aggressorSide}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function OutputList({ outputs }: { outputs: readonly Output[] }) {
  const { first, more, last } = shortened(outputs);
  const line = (o: Output, key: string) => (
    <li key={key} className={`out-${o.type.toLowerCase()}`}>
      <span className="out-dot" aria-hidden="true" />
      {describeOutput(o)}
    </li>
  );
  return (
    <ul className="outputs">
      {first.map((o, i) => line(o, `${i}`))}
      {more > 0 && <li className="muted">… and {more} more</li>}
      {last.map((o) => line(o, "last"))}
    </ul>
  );
}

export function Hash({ value }: { value: string }) {
  return (
    <code className="hash" title={value}>
      {value}
    </code>
  );
}

export const Icon = {
  play: (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <path d="M7 4v16l13-8z" />
    </svg>
  ),
  pause: (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <path d="M6 4h4v16H6zM14 4h4v16h-4z" />
    </svg>
  ),
  back: (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 5 9 12l10 7z" />
      <path d="M5 5v14" />
    </svg>
  ),
  forward: (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m5 5 10 7-10 7z" />
      <path d="M19 5v14" />
    </svg>
  ),
  check: (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="m5 12 5 5 9-10" />
    </svg>
  ),
  cross: (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  ),
  logo: (
    <svg aria-hidden="true" width="28" height="28" viewBox="0 0 32 32" fill="none">
      <rect x="3" y="5" width="11" height="4" rx="2" fill="#f0883e" />
      <rect x="3" y="12" width="17" height="4" rx="2" fill="#f0883e" opacity="0.7" />
      <rect x="3" y="19" width="14" height="4" rx="2" fill="#58a6ff" opacity="0.7" />
      <rect x="3" y="26" width="22" height="4" rx="2" fill="#58a6ff" />
    </svg>
  ),
};
