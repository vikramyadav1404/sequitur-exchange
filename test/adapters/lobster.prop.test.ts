// Round trip (D52): an engine run, written as LOBSTER files by an independent writer, must come back as the
// same book. Files with little depth that start in the middle of a run have all the gaps of the real ones:
// orders from before the file, levels that drop out of view, change there, and come back.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseMessage, parsePublishedBook } from "../../src/adapters/lobster.js";
import { EngineCheck } from "../../src/adapters/lobsterEngine.js";
import { LobsterBook, rebuild } from "../../src/adapters/lobsterRebuild.js";
import { commandsArb } from "../gen/commands.js";
import type { Command } from "../../src/domain/types.js";
import { must, who } from "../support/builders.js";
import { writeLobster } from "../support/lobsterWriter.js";

const runs = (n: number) => ({ numRuns: Number(process.env["PROP_RUNS"] ?? n) });

describe("LOBSTER round trip (properties)", { timeout: 600_000 }, () => {
  it("a file with every level from the first order on rebuilds the exact book: ids, FIFO order, quantities", () => {
    fc.assert(
      fc.property(commandsArb({}, 80), (cmds) => {
        const f = writeLobster(cmds, 20);
        const book = new LobsterBook({ depth: 20, bids: [], asks: [] });
        f.messages.forEach((m, i) => {
          expect(book.next(must(parseMessage(m)), must(parsePublishedBook(f.orderbook[i] ?? "")))).toBeUndefined();
          expect(book.difference(20)).toBeUndefined();
        });
        expect([book.unknown, book.revealed]).toEqual([0, 0]);
        const ids = (["Buy", "Sell"] as const).flatMap((side) => {
          const levels = side === "Buy" ? book.client.book().bids : book.client.book().asks;
          return levels.flatMap((l) => l.orders.map((o) => ({ id: o.orderId, side, price: l.price, qty: o.qty })));
        });
        const written = f.orders.map(({ id, side, price, qty }) => ({ id, side, price, qty }));
        const byPriority = (side: string) => written.filter((o) => o.side === side).sort((a, b) => (side === "Buy" ? b.price - a.price : a.price - b.price));
        expect(ids).toEqual([...byPriority("Buy"), ...byPriority("Sell")]); // sort is stable, so FIFO order stays
      }),
      runs(150),
    );
  });

  it("a file with little depth that starts in the middle of a run matches on every row", () => {
    fc.assert(
      fc.property(commandsArb({}, 120), fc.integer({ min: 1, max: 4 }), fc.nat({ max: 60 }), (cmds, depth, start) => {
        const f = writeLobster(cmds, depth);
        const [messages, orderbook] = [f.messages.slice(start), f.orderbook.slice(start)];
        const r = rebuild(messages.join("\n"), orderbook.join("\n"));
        expect([r.mismatch, r.problems]).toEqual([undefined, []]);
        expect(r.rows).toBe(messages.length);
        expect(r.applied).toBe(Math.max(0, messages.length - 1));
        expect([...r.skipped.keys()]).toEqual(messages.length === 0 ? [] : ["first row: already in the starting book"]);
        const last = orderbook.at(-1);
        if (last !== undefined) {
          const { bids, asks } = must(parsePublishedBook(last));
          expect(r.book).toEqual({ bids, asks });
        }
      }),
      runs(300),
    );
  });

  it("such files really have gaps, and our engine fills the same orders in all of them", () => {
    let unknown = 0;
    let revealed = 0;
    let same = 0;
    // Every order gets a trader of its own: a taker that skips its own resting order (self-match prevention)
    // looks like a broken queue in a record that has no traders.
    const alone = (cmds: Command[]) => cmds.map((c, i): Command => ("participant" in c ? { ...c, participant: who(`T${i}`) } : c));
    for (const [cmds, depth, start] of fc.sample(fc.tuple(commandsArb({}, 120).map(alone), fc.integer({ min: 1, max: 4 }), fc.nat({ max: 20 })), { numRuns: 300, seed: 7 })) {
      const f = writeLobster(cmds, depth);
      const check = new EngineCheck();
      const r = rebuild(f.messages.slice(start).join("\n"), f.orderbook.slice(start).join("\n"), undefined, check);
      expect([r.mismatch, check.different, check.examples]).toEqual([undefined, 0, []]);
      unknown += r.unknown;
      revealed += r.revealed;
      same += check.same;
    }
    expect(Math.min(unknown, revealed, same)).toBeGreaterThan(50);
  });

  it("one wrong size in the message file is reported at exactly that row", () => {
    fc.assert(
      fc.property(commandsArb({}, 60), fc.integer({ min: 1, max: 4 }), fc.nat(), fc.integer({ min: 1, max: 5 }), (cmds, depth, pick, by) => {
        const f = writeLobster(cmds, depth);
        if (f.messages.length < 2) return;
        const row = 1 + (pick % (f.messages.length - 1)); // not the first one, which is not applied
        const messages = f.messages.map((m, i) => (i === row ? m.split(",").map((c, k) => (k === 3 ? String(Number(c) + by) : c)).join(",") : m));
        expect(rebuild(messages.join("\n"), f.orderbook.join("\n")).mismatch).toMatch(new RegExp(`^row ${row + 1}: (bid|ask) level `));
      }),
      runs(200),
    );
  });

  it("a time that a program kept as a float still gives the exact nanosecond", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1e9, max: 86_400e9 }), (ns) => {
        expect(must(parseMessage(`${(ns / 1e9).toPrecision(17)},7,0,0,-1,-1`)).timeNs).toBe(ns);
      }),
      runs(1000),
    );
  });

  it("no text makes the reader or the rebuild throw", () => {
    const cell = fc.oneof(fc.constantFrom("1", "4", "7", "-1", "0", "100", "34200.5", "9999999999", "-9999999999", "", "x", "1e3"), fc.string({ maxLength: 5 }));
    const line = fc.array(cell, { maxLength: 9 }).map((c) => c.join(","));
    const text = fc.array(line, { maxLength: 6 }).map((l) => l.join("\n"));
    fc.assert(
      fc.property(text, text, fc.option(fc.nat({ max: 3 }), { nil: undefined }), (a, b, levels) => {
        parseMessage(a);
        parsePublishedBook(b);
        rebuild(a, b, levels);
      }),
      runs(300),
    );
  });
});
