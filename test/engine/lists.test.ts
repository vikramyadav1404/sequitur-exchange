// Everybody's resting orders are a list of their own (D89). Most tests see that a list is wrong only if an answer is wrong because of it. Here
// each list is compared with the whole book: in a closing auction, in the state that a page begins with, and in random markets. The order in
// the list counts, too: at the same price it has to be the order of the queue, or a mass cancel takes the orders in a wrong one. No hash shows
// that, because the lists are not a part of the state.

import { describe, expect, it } from "vitest";
import type { OrderBook } from "../../src/book/orderBook.js";
import { price, type EngineCommand, type Output, type ParticipantId, type SeqNo } from "../../src/domain/types.js";
import { initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { stateHash } from "../../src/replay/replay.js";
import { decodeState, encodeState } from "../../src/server/startState.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { marketMix } from "../../src/sim/marketMix.js";
import { textFile } from "../../src/storage/fs.js";
import { largeSnapshot, readLargeSnapshot } from "../../src/storage/largeSnapshot.js";
import { decodeSnapshot, encodeSnapshot } from "../../src/storage/snapshot.js";
import { amend, buy, cancelAll, cancelled, must, sell } from "../support/builders.js";
import { listProblems } from "../support/invariants.js";

const next = (state: EngineState, command: EngineCommand) => stepInPlace(state, { seq: (state.lastSeq + 1) as SeqNo, ts: 0, command });

/** Runs the commands, and after each of them everybody's list has to be right. Returns the last state and the last answer. */
function market(commands: readonly EngineCommand[], state: EngineState = initialState()): { readonly state: EngineState; readonly outputs: readonly Output[] } {
  let last: { state: EngineState; outputs: readonly Output[] } = { state, outputs: [] };
  for (const command of commands) {
    last = next(last.state, command);
    expect(listProblems(last.state.book), JSON.stringify(command)).toEqual([]);
  }
  return last;
}

/** The state that a page has if it begins now (D81). It comes over the network. */
const pageOf = (state: EngineState): EngineState => must(decodeState(JSON.parse(JSON.stringify(encodeState(state, "00000000", stateHash(state)))))).state;

/** What a cancel of all orders of `who` has to say, found without his list: best price first, and at each price as in the queue (D88). */
function inTheBook(book: OrderBook, who: ParticipantId): Output[] {
  const found: Output[] = [];
  for (const side of ["Buy", "Sell"] as const) {
    book.eachOrder(side, (_price, o) => {
      if (o.participant === who) found.push(cancelled(o.orderId, o.qty));
    });
  }
  return found;
}

/** Everybody's list is right, and stays so while one participant after the other cancels all of his orders. This empties the book. */
function checkAndEmpty(book: OrderBook, where: string): void {
  expect(listProblems(book), where).toEqual([]);
  for (const { who } of book.internals().byOwner) {
    const wanted = inTheBook(book, who);
    expect(book.cancelAllOf(who), `${where}: all orders of ${who}`).toEqual(wanted);
    expect(listProblems(book), `${where}: without ${who}`).toEqual([]);
  }
  expect(book.restingCount(), where).toBe(0);
}

/** Does anybody have more than one order at the same price? Only then can the order in a list be a wrong one. */
const severalAtOnePrice = (book: OrderBook): boolean => {
  const { bids, asks } = book.snapshot();
  return [...bids, ...asks].some((l) => new Set(l.orders.map((o) => o.participant)).size < l.orders.length);
};

describe("everybody's list of resting orders (D89)", () => {
  // In the end Asha has four buys at 100: #3, #5, #1 and #4, in this order. Ravi's #2 is in front of them.
  const auction: readonly EngineCommand[] = [
    { type: "PhaseChange", to: "AuctionInput", referencePrice: must(price(100)), bandPercent: 10 },
    buy(1, 100, 5, "asha"),
    buy(2, 100, 4, "ravi"),
    buy(3, 100, 3, "asha"),
    buy(4, 99, 2, "asha"),
    buy(5, 100, 2, "asha"),
    sell(6, 104, 3, "asha"),
    sell(7, 104, 2, "asha"),
    amend(1, { qty: 6 }), // more lots: behind #3 and #5
    amend(4, { price: 100 }), // another price: behind all that are there
    amend(3, { qty: 2 }), // fewer lots: stays where it is
    amend(6, { qty: 4 }), // the same on the other side: behind #7
  ];

  it("closing auction: an amend that loses its place puts the order behind his others, and a mass cancel takes them in the order of the queue", () => {
    expect(market([...auction, cancelAll("asha")]).outputs).toEqual([
      ...[cancelled(3, 2), cancelled(5, 2), cancelled(1, 6), cancelled(4, 2), cancelled(7, 2), cancelled(6, 4)],
      { type: "AllCancelled", orders: 6 },
    ]);
  });

  it("closing auction: an order that is filled leaves his list, one that is partly filled keeps its place, and a mass cancel takes the rest in the order of the queue", () => {
    // Seven lots at 100: all four of #2, both of #3, and one of the two of #5.
    const closed = market([...auction, sell(8, 100, 7, "meera"), { type: "PhaseChange", to: "Closed" }]);
    expect(closed.outputs.filter((o) => o.type === "Fill").map((o) => [o.takerId, o.qty])).toEqual([[2, 4], [3, 2], [5, 1]]);
    expect(market([cancelAll("asha")], closed.state).outputs).toEqual([
      ...[cancelled(5, 1), cancelled(1, 6), cancelled(4, 2), cancelled(7, 2), cancelled(6, 4)],
      { type: "AllCancelled", orders: 5 },
    ]);
  });

  it("a page that begins with the state has several orders at one price in the order of the queue, and a mass cancel takes them in the same order there", () => {
    const live = market([
      buy(1, 100, 5, "asha"),
      buy(2, 100, 1, "ravi"),
      buy(3, 100, 2, "asha"),
      buy(4, 99, 1, "asha"),
      buy(5, 100, 3, "asha"),
      sell(6, 105, 2, "asha"),
      sell(7, 105, 4, "ravi"),
      sell(8, 105, 1, "asha"),
      amend(1, { qty: 6 }), // behind #3 and #5
      amend(6, { qty: 3 }), // behind #8
      sell(9, 100, 2, "meera"), // takes #2, and one of the two lots of #3
    ]).state;
    const page = pageOf(live);
    expect(listProblems(page.book)).toEqual([]);
    for (const state of [live, page]) {
      expect(market([buy(10, 100, 7, "asha"), cancelAll("asha")], state).outputs).toEqual([
        ...[cancelled(3, 1), cancelled(5, 3), cancelled(1, 6), cancelled(10, 7), cancelled(4, 1), cancelled(8, 1), cancelled(6, 3)],
        { type: "AllCancelled", orders: 7 },
      ]);
    }
  });

  it.each([
    ["random markets: right after every event, and in a book that was read again or copied", marketMix],
    ["the same where orders are changed while they are filled (D87)", amendMix],
    ["the same where the market is halted and orders are cancelled all at once (D88)", haltMix],
    ["the same where traders are disabled and come back (D92)", (seed: number, n: number) => haltMix(seed, n, true)],
  ] as const)("%s", (_name, make) => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 30; seed++) {
      let state = initialState();
      make(seed, 200).forEach((command, i) => {
        const inAuction = state.phase.kind === "ClosingAuction";
        const r = next(state, command);
        state = r.state;
        const where = `${make.name}(${seed}, 200), event ${i + 1}`;
        expect(listProblems(state.book), where).toEqual([]);
        if (inAuction && r.outputs.some((o) => o.type === "Amended")) seen.add("amend in an auction");
        if (inAuction && r.outputs.some((o) => o.type === "Fill")) seen.add("fill in an auction");
        if ((i + seed) % 10 !== 0) return;
        if (severalAtOnePrice(state.book)) seen.add("several orders at one price are read again");
        const lines: string[] = [];
        largeSnapshot(state, undefined, (piece) => lines.push(piece));
        checkAndEmpty(must(decodeSnapshot(encodeSnapshot(state))).book, `${where}, small snapshot`);
        checkAndEmpty(must(readLargeSnapshot(textFile(lines.join("")))).state.book, `${where}, snapshot in lines`);
        checkAndEmpty(pageOf(state).book, `${where}, page`);
        checkAndEmpty(state.book.clone(), `${where}, copy`);
      });
      checkAndEmpty(state.book, `${make.name}(${seed}, 200), at the end`);
    }
    expect(seen).toEqual(new Set(["amend in an auction", "fill in an auction", "several orders at one price are read again"]));
  });
});
