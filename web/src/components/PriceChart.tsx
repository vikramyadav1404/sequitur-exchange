import type { Trade } from "../../../src/marketdata/feed.js";
import { priceLabels } from "./priceLabels.js";

type Props = { readonly trades: readonly Trade[]; readonly last?: number; readonly empty?: string };

/** Trade prices in the order they happened. */
export function PriceChart({ trades, last = 60, empty = "Not enough trades yet." }: Props) {
  const shown = trades.slice(-last);
  if (shown.length < 2) return <p className="muted">{empty}</p>;

  const w = 520;
  const h = 150;
  const pad = 8;
  const left = 34; // room for the price labels
  const prices = shown.map((t) => t.price as number);
  const lo = Math.min(...prices) - 1;
  const hi = Math.max(...prices) + 1;
  const x = (i: number) => left + (i / (shown.length - 1)) * (w - left - pad);
  const y = (p: number) => pad + ((hi - p) / (hi - lo)) * (h - pad * 2);
  const line = shown.map((t, i) => `${x(i).toFixed(1)},${y(t.price).toFixed(1)}`).join(" ");
  const area = `${left},${h - pad} ${line} ${w - pad},${h - pad}`;
  const lastTrade = shown[shown.length - 1] as Trade;

  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`Last ${shown.length} trade prices, from ${prices[0]} to ${lastTrade.price}`}>
        <defs>
          <linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#58a6ff" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#58a6ff" stopOpacity="0" />
          </linearGradient>
        </defs>
        {priceLabels(lo + 1, hi - 1).map((p) => (
          <g key={p}>
            <line x1={left} x2={w - pad} y1={y(p)} y2={y(p)} className="chart-grid" />
            <text x={0} y={y(p) + 4} className="chart-label">
              {p}
            </text>
          </g>
        ))}
        <polygon points={area} fill="url(#chart-fill)" />
        <polyline points={line} fill="none" stroke="#58a6ff" strokeWidth="2" strokeLinejoin="round" />
        <circle cx={x(shown.length - 1)} cy={y(lastTrade.price)} r="4" fill="#58a6ff" />
      </svg>
    </figure>
  );
}
