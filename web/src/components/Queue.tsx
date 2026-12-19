import type { BookSnapshot } from "../../../src/domain/book.js";
import type { LevelKey } from "./Ladder.js";

type Props = {
  readonly snapshot: BookSnapshot;
  readonly level: LevelKey | undefined;
  readonly me?: string; // participant of the signed-in trader
};

/** The orders resting at one price, in the order they will fill (price-time priority). */
export function Queue({ snapshot, level, me }: Props) {
  if (level === undefined) return <p className="muted">Click a price in the book to see its queue.</p>;
  const levels = level.side === "Buy" ? snapshot.bids : snapshot.asks;
  const found = levels.find((l) => l.price === level.price);
  if (found === undefined) return <p className="muted">No orders rest at {level.price} any more.</p>;

  return (
    <ol className="queue">
      {found.orders.map((o, i) => {
        const mine = me !== undefined && o.participant === me;
        return (
          <li key={o.orderId} className={mine ? "mine" : undefined}>
            <span className="queue-pos">{i + 1}</span>
            <span>
              order #{o.orderId}
              {mine && <span className="tag">yours</span>}
            </span>
            <span>qty {o.qty}</span>
          </li>
        );
      })}
    </ol>
  );
}
