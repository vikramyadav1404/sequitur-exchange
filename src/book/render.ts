import type { BookSnapshot, LevelSnapshot } from "../domain/book.js";

/**
 * ASCII price ladder for snapshot tests.
 * Asks are printed worst -> best (so the best ask sits just above the spread line),
 * then bids best -> worst. Each order is `#id:qty`, in FIFO order.
 *
 *   ASK  103 | #4:5
 *   ASK  101 | #2:3 #3:1
 *   ----------------
 *   BID  100 | #1:5
 */
export function renderBook(snap: BookSnapshot): string {
  if (snap.bids.length === 0 && snap.asks.length === 0) return "(empty book)";
  const width = [...snap.bids, ...snap.asks].reduce((n, l) => Math.max(n, String(l.price).length), 1);
  const line = (label: string, l: LevelSnapshot): string =>
    `${label} ${String(l.price).padStart(width)} | ${l.orders.map((o) => `#${o.orderId}:${o.qty}`).join(" ")}`;

  const rows: string[] = [];
  for (const l of [...snap.asks].reverse()) rows.push(line("ASK", l));
  rows.push("-".repeat(width + 6));
  for (const l of snap.bids) rows.push(line("BID", l));
  return rows.join("\n");
}
