import type { L2Book } from "../../../src/marketdata/feed.js";
import type { Side } from "../../../src/domain/types.js";

export type LevelKey = { readonly side: Side; readonly price: number };

type Props = {
  readonly book: L2Book;
  readonly selected?: LevelKey | undefined;
  readonly onSelect?: (level: LevelKey) => void;
  readonly depth?: number; // price levels shown per side
};

/** Price ladder: asks above the spread (best ask nearest to it), bids below (best bid nearest to it). */
export function Ladder({ book, selected, onSelect, depth = 8 }: Props) {
  const asks = book.asks.slice(0, depth);
  const bids = book.bids.slice(0, depth);
  const max = Math.max(1, ...asks.map(([, q]) => q), ...bids.map(([, q]) => q));
  const bestBid = bids[0]?.[0];
  const bestAsk = asks[0]?.[0];
  const spread = bestBid !== undefined && bestAsk !== undefined ? bestAsk - bestBid : undefined;

  const row = (side: Side, p: number, q: number) => {
    const isSel = selected?.side === side && selected.price === p;
    return (
      <button
        key={`${side}-${p}`}
        type="button"
        className={`ladder-row ${side === "Buy" ? "bid" : "ask"}${isSel ? " selected" : ""}`}
        aria-pressed={isSel}
        onClick={() => onSelect?.({ side, price: p })}
      >
        <span className="ladder-price">{p}</span>
        <span className="ladder-bar" aria-hidden="true">
          <span style={{ width: `${Math.round((q / max) * 100)}%` }} />
        </span>
        <span className="ladder-qty">{q}</span>
      </button>
    );
  };

  return (
    <div className="ladder">
      <div className="ladder-head">
        <span>Price</span>
        <span>Depth</span>
        <span>Qty</span>
      </div>
      {asks.length === 0 && <p className="empty">No asks</p>}
      {[...asks].reverse().map(([p, q]) => row("Sell", p, q))}
      <div className="ladder-spread">{spread === undefined ? "no spread" : `spread ${spread}`}</div>
      {bids.map(([p, q]) => row("Buy", p, q))}
      {bids.length === 0 && <p className="empty">No bids</p>}
    </div>
  );
}
