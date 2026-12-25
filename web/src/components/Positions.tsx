// Positions panel (D35): built from the engine's events and outputs only, FIFO lots, no floats.

import type { PositionReport } from "../../../src/projection/positions.js";

const avg = (r: PositionReport): string => {
  if (r.avgEntry === null) return "flat";
  if (r.avgEntry.den === 1n) return String(r.avgEntry.num);
  return `${r.avgEntry.num}/${r.avgEntry.den} (${(Number(r.avgEntry.num) / Number(r.avgEntry.den)).toFixed(2)})`;
};

export function Positions({ rows, me, label }: { rows: readonly PositionReport[]; me: string; label: (who: string) => string }) {
  if (rows.length === 0) return <p className="muted">No trades yet.</p>;
  return (
    <table className="table positions">
      <thead>
        <tr>
          <th>Trader</th>
          <th>Position</th>
          <th>Avg entry</th>
          <th>Realised</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.participant} className={r.participant === me ? "me" : undefined}>
            <td>{label(r.participant)}</td>
            <td className={r.position > 0 ? "bid-text" : r.position < 0 ? "ask-text" : undefined}>
              {r.position > 0 ? "+" : ""}
              {r.position}
            </td>
            <td>{avg(r)}</td>
            <td className={r.realisedPnl > 0n ? "ok-text" : r.realisedPnl < 0n ? "bad-text" : undefined}>{String(r.realisedPnl)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** For a page that has not seen every trade: only what everybody has. */
export function Lots({ rows, me, label }: { rows: readonly (readonly [string, number])[]; me: string; label: (who: string) => string }) {
  if (rows.length === 0) return <p className="muted">Nobody has a position.</p>;
  return (
    <table className="table positions">
      <thead>
        <tr>
          <th>Trader</th>
          <th>Position</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([who, lots]) => (
          <tr key={who} className={who === me ? "me" : undefined}>
            <td>{label(who)}</td>
            <td className={lots > 0 ? "bid-text" : "ask-text"}>
              {lots > 0 ? "+" : ""}
              {lots}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
