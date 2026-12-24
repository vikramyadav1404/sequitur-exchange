// Positions panel (D35): built from the engine's events and outputs only, FIFO lots, no floats.

import type { PositionReport } from "../../../src/projection/positions.js";

const avg = (r: PositionReport): string => {
  if (r.avgEntry === null) return "flat";
  if (r.avgEntry.den === 1n) return String(r.avgEntry.num);
  return `${r.avgEntry.num}/${r.avgEntry.den} (${(Number(r.avgEntry.num) / Number(r.avgEntry.den)).toFixed(2)})`;
};

export function Positions({ rows, me }: { rows: readonly PositionReport[]; me: string }) {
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
            <td>{r.participant === me ? `${r.participant} (you)` : r.participant}</td>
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
