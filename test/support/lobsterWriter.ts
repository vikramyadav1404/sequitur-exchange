// Writes an engine run as a pair of LOBSTER files (D52), for round-trip tests of the adapter. It shares no
// code with the adapter and keeps its own naive book: a list of orders, summed up again after every row.
//
// Like the real files it reports only what can be seen in the best `depth` levels, one change per row, and
// an order that lost its place comes back under a new id. Some times have more digits than the format allows.

import { OrderBook } from "../../src/book/orderBook.js";
import { L3Publisher } from "../../src/marketdata/l3.js";
import type { Command, SeqNo, Side } from "../../src/domain/types.js";

type Order = { engineId: number; id: number; side: Side; price: number; qty: number };
export type LobsterFiles = { readonly messages: string[]; readonly orderbook: string[]; readonly orders: readonly Readonly<Order>[] };

export function writeLobster(cmds: readonly Command[], depth: number): LobsterFiles {
  const engine = new OrderBook();
  const feed = new L3Publisher();
  const orders: Order[] = []; // in arrival order
  const messages: string[] = [];
  const orderbook: string[] = [];
  let nextId = 5000;
  let view = bookRow(orders, depth);

  /** Write one change that has just been made to `orders`, if it can be seen. */
  const write = (i: number, type: number, o: Order, size: number) => {
    const now = bookRow(orders, depth);
    if (now === view) return;
    view = now;
    const time = 34_200 + i / 1000;
    messages.push([i % 2 === 0 ? time.toFixed(9) : time.toPrecision(17), type, o.id, size, o.price, o.side === "Buy" ? 1 : -1].join(","));
    orderbook.push(now);
  };
  const take = (o: Order, size: number) => {
    o.qty -= size;
    if (o.qty === 0) orders.splice(orders.indexOf(o), 1);
  };

  cmds.forEach((command, i) => {
    const before = engine.snapshot();
    const outputs = engine.apply(command);
    const event = { seq: (i + 1) as SeqNo, ts: 0, command };
    const find = (id: number) => orders.find((o) => o.engineId === id) as Order;
    for (const m of feed.publish(event, outputs, before, engine.snapshot())) {
      if (m.type === "OrderAdded") {
        const o = { engineId: m.orderId, id: nextId++, side: m.side, price: m.price, qty: m.qty };
        orders.push(o);
        write(i, 1, o, o.qty);
      } else if (m.type === "Trade") {
        const o = find(m.makerId);
        take(o, m.qty);
        write(i, 4, o, m.qty);
      } else {
        const o = find(m.orderId); // undefined if the trades already used it up
        const left = m.type === "OrderReduced" ? m.qty : 0;
        const size = o === undefined ? 0 : o.qty - left;
        if (size === 0) continue;
        take(o, size);
        write(i, left === 0 ? 3 : 2, o, size);
      }
    }
  });
  return { messages, orderbook, orders };
}

/** ask price, ask size, bid price, bid size for each level; an empty level has size 0 and a price of ten digits. */
function bookRow(orders: readonly Order[], depth: number): string {
  const levels = (side: Side) => {
    const prices = [...new Set(orders.filter((o) => o.side === side).map((o) => o.price))].sort((a, b) => (side === "Buy" ? b - a : a - b));
    return prices.map((p) => `${p},${orders.filter((o) => o.side === side && o.price === p).reduce((n, o) => n + o.qty, 0)}`);
  };
  const [asks, bids] = [levels("Sell"), levels("Buy")];
  return Array.from({ length: depth }, (_, i) => `${asks[i] ?? "9999999999,0"},${bids[i] ?? "-9999999999,0"}`).join(",");
}
