// Examples for the LOBSTER adapter (D52, D53): the format, every reason to skip a row, and the reports.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIRST_RESERVED_ID, parseMessage, parsePublishedBook } from "../../src/adapters/lobster.js";
import { EngineCheck } from "../../src/adapters/lobsterEngine.js";
import { LobsterBook, rebuild, Rebuild, showReport, type RebuildReport } from "../../src/adapters/lobsterRebuild.js";
import { must } from "../support/builders.js";

const fixture = (name: string): string => readFileSync(`examples/lobster/${name}`, "utf8");
const problem = (r: ReturnType<typeof parseMessage> | ReturnType<typeof parsePublishedBook>): string => (r.ok ? "ok" : r.error);

describe("message rows", () => {
  it("reads every event type; time becomes integer nanoseconds", () => {
    const onOrder = { timeNs: 34_200_000_000_123, orderId: 7, side: "Buy", price: 911_400, qty: 30 };
    expect([1, 2, 3, 4].map((t) => parseMessage(`34200.000000123,${t},7,30,911400,1`))).toEqual(
      ["New", "PartialCancel", "Delete", "Execution"].map((type) => ({ ok: true, value: { type, ...onOrder } })),
    );
    expect(parseMessage("1,1,7,30,911400,-1")).toMatchObject({ value: { side: "Sell", timeNs: 1_000_000_000 } });
    expect(parseMessage("34200.5,5,0,10,123500,1")).toEqual({ ok: true, value: { type: "HiddenExecution", timeNs: 34_200_500_000_000 } });
    expect(parseMessage("86400,6,-1,0,0,-1")).toEqual({ ok: true, value: { type: "Cross", timeNs: 86_400_000_000_000 } });
    expect(parseMessage("34210,7,0,0,-1,-1")).toMatchObject({ value: { type: "Halt" } });
  });

  it("a time with more than 9 decimals is rounded to the nearest nanosecond", () => {
    const ns = (time: string) => must(parseMessage(`${time},7,0,0,-1,-1`)).timeNs;
    expect(["34200.100000000004", "34200.10000000049", "34200.1000000005", "34200.100000000996"].map(ns)).toEqual([34_200_100_000_000, 34_200_100_000_000, 34_200_100_000_001, 34_200_100_000_001]);
    expect(["34200.9999999996", "86400.0000000004"].map(ns)).toEqual([34_201_000_000_000, 86_400_000_000_000]);
    expect(parseMessage("86400.0000000005,7,0,0,-1,-1").ok).toBe(false);
  });

  it("says what is wrong with a bad row", () => {
    const bad = [
      "34200,1,7,30,911400", "34200,1,7,30,911400,1,0", "-1,1,7,30,911400,1", "34200.,1,7,30,911400,1", "34200.5.5,1,7,30,911400,1", "86400.000000001,1,7,30,911400,1",
      "x34200,1,7,30,911400,1", "34200,8,7,30,911400,1", "34200,toString,7,30,911400,1", "34200,1,7.5,30,911400,1", "34200,1,0,30,911400,1", `34200,1,${FIRST_RESERVED_ID},30,911400,1`,
      "34200,1,7,0,911400,1", "34200,1,7,30,-1,1", "34200,1,7,30,1e5,1", "34200,1,7,30,911400,0", "34200,1,7,30,911400,1 ",
    ];
    expect(bad.map((l) => `${l} -> ${problem(parseMessage(l))}`)).toMatchInlineSnapshot(`
      [
        "34200,1,7,30,911400 -> expected 6 columns, got 5",
        "34200,1,7,30,911400,1,0 -> expected 6 columns, got 7",
        "-1,1,7,30,911400,1 -> time "-1" is not seconds after midnight",
        "34200.,1,7,30,911400,1 -> time "34200." is not seconds after midnight",
        "34200.5.5,1,7,30,911400,1 -> time "34200.5.5" is not seconds after midnight",
        "86400.000000001,1,7,30,911400,1 -> time "86400.000000001" is not seconds after midnight",
        "x34200,1,7,30,911400,1 -> time "x34200" is not seconds after midnight",
        "34200,8,7,30,911400,1 -> unknown event type "8"",
        "34200,toString,7,30,911400,1 -> unknown event type "toString"",
        "34200,1,7.5,30,911400,1 -> order id "7.5" is not an integer",
        "34200,1,0,30,911400,1 -> order id: invalid orderId: 0 (must be a positive integer)",
        "34200,1,4503599627370496,30,911400,1 -> order id 4503599627370496 is too large",
        "34200,1,7,0,911400,1 -> size: invalid qty: 0 (must be a positive integer)",
        "34200,1,7,30,-1,1 -> price: invalid price: -1 (must be a positive integer)",
        "34200,1,7,30,1e5,1 -> price "1e5" is not an integer",
        "34200,1,7,30,911400,0 -> direction must be 1 or -1, got "0"",
        "34200,1,7,30,911400,1  -> direction must be 1 or -1, got "1 "",
      ]
    `);
    expect(parseMessage(`34200,1,${FIRST_RESERVED_ID - 1},30,911400,1`).ok).toBe(true);
  });
});

describe("orderbook rows", () => {
  it("reads the occupied levels of both sides", () => {
    expect(parsePublishedBook("101,5,99,6,102,7,-9999999999,0")).toEqual({ ok: true, value: { depth: 2, asks: [[101, 5], [102, 7]], bids: [[99, 6]] } });
    expect(parsePublishedBook("9999999999,0,-9999999999,0")).toEqual({ ok: true, value: { depth: 1, asks: [], bids: [] } });
  });

  it("says what is wrong with a bad row", () => {
    const bad = [
      "", "101,5,99", "101,0,99,6", "9999999999,5,x,6", "101,x,99,6", "101,5,-9999999999,1", "101,5,99,6,101,5,98,6", "101,5,99,6,102,5,99,6", "101,5,99,6,100,5,98,6", "101,5,99,6,102,5,100,6",
      "9999999999,0,99,6,102,5,98,6", "101,5,-9999999999,0,102,5,98,6", "9999999999,0,9999999999,0",
    ];
    expect(bad.map((l) => `${l} -> ${problem(parsePublishedBook(l))}`)).toMatchInlineSnapshot(`
      [
        " -> expected 4 columns per level, got 1 columns",
        "101,5,99 -> expected 4 columns per level, got 3 columns",
        "101,0,99,6 -> ask size 1: invalid qty: 0 (must be a positive integer)",
        "9999999999,5,x,6 -> bid price 1 "x" is not an integer",
        "101,x,99,6 -> ask size 1 "x" is not an integer",
        "101,5,-9999999999,1 -> bid price 1: invalid price: -9999999999 (must be a positive integer)",
        "101,5,99,6,101,5,98,6 -> ask level 2 is not worse than the level before it",
        "101,5,99,6,102,5,99,6 -> bid level 2 is not worse than the level before it",
        "101,5,99,6,100,5,98,6 -> ask level 2 is not worse than the level before it",
        "101,5,99,6,102,5,100,6 -> bid level 2 is not worse than the level before it",
        "9999999999,0,99,6,102,5,98,6 -> ask level 2 follows an empty level",
        "101,5,-9999999999,0,102,5,98,6 -> bid level 2 follows an empty level",
        "9999999999,0,9999999999,0 -> bid size 1: invalid qty: 0 (must be a positive integer)",
      ]
    `);
  });
});

describe("rebuild", () => {
  it("the fixture matches on every row, and every row is accounted for", () => {
    const check = new EngineCheck();
    const r = rebuild(fixture("tiny_message_3.csv"), fixture("tiny_orderbook_3.csv"), undefined, check);
    expect(`${showReport(r)}\n${check.show()}`).toMatchInlineSnapshot(`
      "rows read:     17
      rows applied:  11, 4 of them about an order that the file never introduced
      rows skipped:  6
               1  first row: already in the starting book
               1  hidden execution: never in the visible book
               3  trading halt message: no change of the book
               1  cross trade: not a change of the visible book
      levels taken from the orderbook file when they came into view: 3
      book matches on every row
      executions:            4
        same order filled:   4, 3 of them an order that the file never introduced
        another order:       0, in 0 of them our engine picks one that the file never introduced"
    `);
    expect(r.applied + [...r.skipped.values()].reduce((a, b) => a + b, 0)).toBe(r.rows);
    expect(r.book).toEqual({ asks: [[123_700, 200], [124_000, 50], [124_100, 75]], bids: [[123_300, 120], [123_200, 40], [123_000, 10]] });
  });

  it("executions become trades with the resting order as maker and the other side as aggressor", () => {
    const row = (line: string) => must(parsePublishedBook(line));
    const [unknownBid, unknownAsk] = [FIRST_RESERVED_ID, FIRST_RESERVED_ID + 1]; // the starting book, bids first
    const b = new LobsterBook(row("101,10,99,30"));
    expect(b.next(must(parseMessage("2,1,50,5,99,1")), row("101,10,99,35"))).toBeUndefined();
    b.next(must(parseMessage("3,4,8,10,101,-1")), row("9999999999,0,99,35"));
    b.next(must(parseMessage("4,4,50,2,99,1")), row("9999999999,0,99,33"));
    expect(b.client.trades).toEqual([
      { type: "Trade", seq: 4, eventSeq: 3, makerId: unknownAsk, price: 101, qty: 10, aggressorSide: "Buy" },
      { type: "Trade", seq: 6, eventSeq: 4, makerId: 50, price: 99, qty: 2, aggressorSide: "Sell" },
    ]);
    expect(b.client.book()).toEqual({ asks: [], bids: [{ price: 99, orders: [{ orderId: unknownBid, qty: 30 }, { orderId: 50, qty: 3 }] }] });
  });

  it("goes row by row, and stops for good at the end or at a difference", () => {
    const whole = [fixture("tiny_message_3.csv"), fixture("tiny_orderbook_3.csv")] as const;
    const r = new Rebuild(...whole);
    expect([r.total, r.last, r.report().rows]).toEqual([17, undefined, 0]);
    expect([r.next(), r.next(), r.next()]).toEqual([true, true, true]);
    expect(r.last?.message).toMatchObject({ type: "Execution", orderId: 900, qty: 60 });
    expect(r.last?.published.asks[0]).toEqual([123_600, 40]);
    expect(r.report().book.asks[0]).toEqual([123_600, 40]);
    while (r.next());
    expect([r.next(), r.report()]).toEqual([false, rebuild(...whole)]);

    const wrong = new Rebuild(whole[0].replace("901,40,", "901,41,"), whole[1]); // row 6
    expect([1, 2, 3, 4, 5, 6, 7].map(() => wrong.next())).toEqual([true, true, true, true, true, false, false]);
    expect([wrong.report().rows, wrong.report().mismatch]).toEqual([6, "row 6: ask level 1: rebuilt 40 at 123600, the file has 200 at 123700"]);

    const unreadable = new Rebuild(whole[0].replace("34200.1,", "x,"), whole[1]); // row 2
    unreadable.next();
    unreadable.next();
    expect(unreadable.last?.message).toBeUndefined();
    expect(new Rebuild("1,1,1,5,99,1\n2,1,2,5,99,1", "9999999999,0,99,5").total).toBe(1);
    expect(new Rebuild("1,1,1,5,99,1", "x").next()).toBe(false);
  });

  it("compares only the levels asked for", () => {
    const wrong = fixture("tiny_orderbook_3.csv").split("\n").map((l, i) => (i === 1 ? l.replace("124000,50", "124000,51") : l)).join("\n");
    expect(rebuild(fixture("tiny_message_3.csv"), wrong).mismatch).toBe("row 2: ask level 3: rebuilt 50 at 124000, the file has 51 at 124000");
    expect(rebuild(fixture("tiny_message_3.csv"), wrong, 2).mismatch).toBeUndefined();
    expect(rebuild(fixture("tiny_message_3.csv"), wrong, 3).mismatch).toMatch(/^row 2: ask level 3/);
  });

  /** Depth 2, starting with ask 101 x 10 / 102 x 20 and bid 99 x 30 (all unknown), then these rows. */
  const START = "101,10,99,30,102,20,-9999999999,0";
  const run = (rows: readonly (readonly [message: string, book: string])[]): RebuildReport =>
    rebuild(["1,1,1,30,99,1", ...rows.map(([m]) => m)].join("\n"), [START, ...rows.map(([, b]) => b)].join("\n"));
  const reasons = (r: RebuildReport): string[] => [...r.skipped.keys()].slice(1); // without the first row

  it("counts every message that can't be applied, with its reason, and changes nothing", () => {
    const alone = (message: string) => reasons(run([[message, START]]));
    expect(alone("2,3,77,31,99,1")).toEqual(["unknown order: size does not fit the unknown part of its level"]);
    expect([alone("2,3,77,5,98,1"), alone("2,3,77,5,99,-1")]).toEqual([["unknown order at a level that is not in the book"], ["unknown order at a level that is not in the book"]]);
    expect(run([["nonsense", START]])).toMatchObject({ problems: ["messages line 2: expected 6 columns, got 1"], mismatch: undefined, applied: 0 });
    expect(alone("nonsense")).toEqual(["unreadable row"]);

    // Order 50 comes first here: 5 lots at 99, behind the unknown 30.
    const joined = "101,10,99,35,102,20,-9999999999,0";
    const after50 = (message: string) => reasons(run([["1,1,50,5,99,1", joined], [message, joined]]));
    expect(after50("2,1,50,5,99,1")).toEqual(["new order with an id that is already in the book"]);
    expect([after50("2,3,50,5,100,1"), after50("2,3,50,5,99,-1")]).toEqual([["price or side differs from the order in the book"], ["price or side differs from the order in the book"]]);
    for (const wrongSize of ["2,3,50,4,99,1", "2,3,50,6,99,1", "2,2,50,5,99,1", "2,2,50,6,99,1", "2,4,50,6,99,1"]) {
      expect(after50(wrongSize), wrongSize).toEqual(["size does not fit what is left of the order"]);
    }
  });

  it("a level that comes into view is taken over; a level that appears inside the view is a mismatch", () => {
    expect(run([["2,4,1,10,101,-1", "102,20,99,30,103,7,-9999999999,0"]])).toMatchObject({ mismatch: undefined, revealed: 1, unknown: 1 });
    expect(run([["2,4,1,10,101,-1", "102,20,99,30,103,7,98,1"]]).mismatch).toBe("row 2: bid level 2: rebuilt nothing, the file has 1 at 98"); // the bid side had room, so 98 was empty
    expect(run([["2,2,1,4,101,-1", "101,6,99,30,101.5,7,-9999999999,0"]]).problems).toEqual(['orderbook line 2: ask price 2 "101.5" is not an integer']);
    expect(run([["2,7,0,0,-1,-1", "100,10,99,30,102,20,-9999999999,0"]]).mismatch).toBe("row 2: ask level 1: rebuilt 10 at 101, the file has 10 at 100");
    expect(run([["2,7,0,0,-1,-1", "100,3,99,30,101,10,-9999999999,0"]]).mismatch).toBe("row 2: ask level 1: rebuilt 10 at 101, the file has 3 at 100");
  });

  it("stops at a missing or unreadable orderbook row, and says when the files don't belong together", () => {
    expect(run([["2,7,0,0,-1,-1", "101,10,99,30"]])).toMatchObject({ rows: 1, problems: ["orderbook line 2: 1 levels instead of 2"], mismatch: "row 2: no readable orderbook row to compare with" });
    expect(rebuild("1,1,1,30,99,1\n2,7,0,0,-1,-1\n", `${START}\n`)).toMatchObject({ rows: 1, problems: ["the files do not belong together: 2 messages, 1 orderbook rows"], mismatch: undefined });
    expect(rebuild("", "")).toMatchObject({ rows: 0, applied: 0, problems: [], mismatch: undefined, book: { bids: [], asks: [] } });
    expect(rebuild("1,1,1,30,99,1\r\n", `${START}\r\n`)).toMatchObject({ rows: 1, problems: [], mismatch: undefined }); // Windows line ends
    expect(showReport(run([["x", "y"]]))).toMatchInlineSnapshot(`
      "rows read:     1
      rows applied:  0, 0 of them about an order that the file never introduced
      rows skipped:  1
               1  first row: already in the starting book
      levels taken from the orderbook file when they came into view: 0
      problem: messages line 2: expected 6 columns, got 1
      problem: orderbook line 2: expected 4 columns per level, got 1 columns
      FIRST MISMATCH at row 2: no readable orderbook row to compare with"
    `);
  });
});

describe("the same execution in our engine", () => {
  const check = (rows: readonly (readonly [string, string])[]) => {
    const c = new EngineCheck();
    const r = rebuild(rows.map(([m]) => m).join("\n"), rows.map(([, b]) => b).join("\n"), undefined, c);
    expect([r.mismatch, r.problems]).toEqual([undefined, []]);
    return c;
  };
  const book = (qty: number) => `9999999999,0,${qty === 0 ? "-9999999999,0" : `99,${qty}`}`;

  it("a record that fills the second order of a queue first is reported, and the next execution is compared from there", () => {
    const c = check([
      ["1,1,1,5,99,1", book(5)],
      ["2,1,2,6,99,1", book(11)],
      ["3,1,3,7,99,1", book(18)],
      ["3,1,4,8,99,1", book(26)],
      ["4,4,1,5,99,1", book(21)], // the unknown order, which is first in line: agrees
      ["5,4,3,7,99,1", book(14)], // order 3 before order 2
      ["6,4,2,2,99,1", book(12)], // agrees again
      ["7,2,2,1,99,1", book(11)],
      ["8,4,2,3,99,1", book(8)],
      ["8,4,4,8,99,1", book(0)],
    ]);
    expect(c.show()).toMatchInlineSnapshot(`
      "executions:            5
        same order filled:   4, 1 of them an order that the file never introduced
        another order:       1, in 0 of them our engine picks one that the file never introduced
          row 6: recorded 7 of order 3 at 99, our engine fills 6 of order 2 at 99, 1 of order 3 at 99"
    `);
  });

  it("an execution behind a better price is a difference", () => {
    const two = (qty: number) => `9999999999,0,100,4,9999999999,0,99,${qty}`;
    const c = check([["1,1,1,9,99,1", "9999999999,0,99,9,9999999999,0,-9999999999,0"], ["2,1,2,4,100,1", two(9)], ["3,4,1,5,99,1", two(4)]]);
    expect(c.examples).toEqual(["row 3: recorded 5 of an unknown order at 99, our engine fills 4 of order 2 at 100, 1 of an unknown order at 99"]);
  });

  it("counts apart when our engine picks quantity whose place in the queue the file does not show", () => {
    const c = check([
      ["1,1,1,5,99,1", book(5)],
      ["2,1,2,6,99,1", book(11)],
      ["3,4,2,6,99,1", book(5)], // the rebuild puts the unknown order first, but order 2 was filled
      ["4,4,1,5,99,1", book(0)],
    ]);
    expect(c.show()).toMatchInlineSnapshot(`
      "executions:            2
        same order filled:   1, 1 of them an order that the file never introduced
        another order:       1, in 1 of them our engine picks one that the file never introduced"
    `);
  });

  it("after a difference the next executions are compared again, on both sides of the book", () => {
    const c = check([
      ["1,1,1,5,99,1", "101,3,99,5"],
      ["2,1,2,6,99,1", "101,3,99,11"],
      ["3,4,2,6,99,1", "101,3,99,5"], // order 2 before the unknown one
      ["4,4,7,3,101,-1", book(5)],
      ["5,4,1,5,99,1", book(0)],
    ]);
    expect([c.different, c.same, c.sameUnknown, c.notCompared]).toEqual([1, 2, 2, 0]);
  });

  it("lists at most five examples", () => {
    const wrong = Array.from({ length: 7 }, (_, i): [string, string][] => [[`2,1,${10 + i},1,99,1`, book(6)], [`3,4,${10 + i},1,99,1`, book(5)]]).flat();
    const c = check([["1,1,1,5,99,1", book(5)], ["1,3,1,5,99,1", book(0)], ["1,1,2,5,99,1", book(5)], ...wrong]); // order 2 is always first
    expect([c.different, c.differentUnknown, c.same, c.examples.length]).toEqual([7, 0, 0, 5]);
  });

  it("does not compare while the recorded book is crossed, and goes on when it no longer is", () => {
    const c = check([
      ["1,1,1,5,99,1", book(5)],
      ["2,1,2,4,98,-1", "98,4,99,5"], // our engine would trade here instead of resting the order
      ["2,4,1,1,99,1", "98,4,99,4"],
      ["2,1,9,1,97,1", "98,4,99,4"],
      ["3,4,1,1,99,1", "98,4,99,3"],
      ["4,3,2,4,98,-1", book(3)],
      ["5,4,1,3,99,1", book(0)],
    ]);
    expect(c.show()).toMatchInlineSnapshot(`
      "executions:            3
        same order filled:   1, 1 of them an order that the file never introduced
        another order:       0, in 0 of them our engine picks one that the file never introduced
        not compared:        2, because the recorded book was crossed"
    `);
  });
});
