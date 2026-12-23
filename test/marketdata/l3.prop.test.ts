// The L3 client keeps per-level totals and lookups besides its order lists; they must always agree with the
// plain sums over the orders, and with the engine's book.

import { describe, expect, it } from "vitest";
import { OrderBook } from "../../src/book/orderBook.js";
import { L3Client, L3Publisher, toL3Book } from "../../src/marketdata/l3.js";
import type { OrderId, Price, Qty, SeqNo } from "../../src/domain/types.js";
import { checkCommands, commandsArb } from "../gen/commands.js";

describe("L3Client views", () => {
  it("top(n) is the first n levels of l2(); order() and ordersAt() agree with book() (property)", () => {
    checkCommands(commandsArb({}, 60), (cmds) => {
      const engine = new OrderBook();
      const feed = new L3Publisher();
      const client = new L3Client();
      const seen = new Set<OrderId>();
      cmds.forEach((command, i) => {
        const before = engine.snapshot();
        const outputs = engine.apply(command);
        for (const m of feed.publish({ seq: (i + 1) as SeqNo, ts: 0, command }, outputs, before, engine.snapshot())) {
          client.apply(m);
          if (m.type === "OrderAdded") seen.add(m.orderId);
          const all = client.l2();
          for (const n of [0, 1, 2, 100]) expect(client.top(n)).toEqual({ bids: all.bids.slice(0, n), asks: all.asks.slice(0, n) });
        }
        const book = client.book();
        expect(book).toEqual(toL3Book(engine.snapshot()));
        const listed = new Map<OrderId, unknown>();
        for (const [side, levels] of [["Buy", book.bids], ["Sell", book.asks]] as const) {
          for (const l of levels) {
            expect(client.ordersAt(side, l.price)).toEqual(l.orders);
            for (const o of l.orders) listed.set(o.orderId, { ...o, side, price: l.price });
          }
        }
        for (const id of seen) expect(client.order(id)).toEqual(listed.get(id));
      });
      expect(client.ordersAt("Buy", 1 as Price)).toEqual([]);
    });
  });

  it("messages about orders it never saw change nothing; adding an id again moves the order", () => {
    const client = new L3Client();
    const head = (seq: number) => ({ seq, eventSeq: 1 as SeqNo });
    const [a, b] = [1 as OrderId, 2 as OrderId];
    client.apply({ type: "OrderReduced", ...head(1), orderId: a, qty: 1 as Qty });
    client.apply({ type: "OrderRemoved", ...head(2), orderId: a });
    expect(client.l2()).toEqual({ bids: [], asks: [] });
    client.apply({ type: "OrderAdded", ...head(3), orderId: a, side: "Buy", price: 9 as Price, qty: 4 as Qty });
    client.apply({ type: "OrderAdded", ...head(4), orderId: b, side: "Buy", price: 9 as Price, qty: 5 as Qty });
    client.apply({ type: "OrderAdded", ...head(5), orderId: a, side: "Sell", price: 11 as Price, qty: 6 as Qty });
    expect([client.top(5), client.ordersAt("Buy", 9 as Price)]).toEqual([{ bids: [[9, 5]], asks: [[11, 6]] }, [{ orderId: b, qty: 5 }]]);
  });
});
