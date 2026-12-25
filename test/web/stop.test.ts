// What the page sends for a halt and a mass cancel, and what it says about them (D88).

import { describe, expect, it } from "vitest";
import { initialState, stepInPlace } from "../../src/engine/engine.js";
import { parseCommand } from "../../src/log/eventLog.js";
import { price, type EngineCommand, type SeqNo } from "../../src/domain/types.js";
import { bodyOf, describeStop, describeStopped, openCounts, shortened, SHOWN } from "../../web/src/exchange/stop.js";
import { amendWhole, buy, cancel, cancelAll, cancelEverybody, disable, enable, halt, marketBuy, must, operatorCancels, postBuy, resume, sell } from "../support/builders.js";

describe("what the page sends", () => {
  it("a new order without its number and its trader, and everything else as it is: whose orders the operator cancels is never left out", () => {
    const { orderId: _id, participant: _who, ...rest } = postBuy(7, 100, 2, "Asha") as Extract<EngineCommand, { type: "NewLimit" }>;
    expect(bodyOf(postBuy(7, 100, 2, "Asha"))).toStrictEqual(rest);
    expect(bodyOf(cancelAll("Asha"))).toStrictEqual({ type: "CancelAll" }); // the server knows who sends it
    expect(bodyOf(operatorCancels("Asha"))).toStrictEqual({ type: "OperatorCancel", participant: "Asha" });
    expect(bodyOf(cancelEverybody)).toStrictEqual({ type: "OperatorCancel", everybody: true });
    for (const c of [halt, resume, disable("Asha"), enable("Asha"), cancel(3), amendWhole(3, 5), { type: "PhaseChange", to: "Closed" }, { type: "ConfigSet", config: {} }] as EngineCommand[]) {
      expect(bodyOf(c)).toStrictEqual(c);
      expect(parseCommand(bodyOf(c))).toEqual({ ok: true, value: c });
    }
  });
});

describe("whose orders there are to cancel", () => {
  it("counts the ones in the book and the ones that wait for an auction, by name", () => {
    let state = initialState();
    const run = (...commands: EngineCommand[]) => commands.forEach((command) => (state = stepInPlace(state, { seq: (state.lastSeq + 1) as SeqNo, ts: 0, command }).state));
    expect(openCounts(state)).toEqual([]);
    run(buy(1, 99, 1, "Ravi"), sell(2, 101, 1, "Asha"), sell(3, 102, 1, "Asha"));
    expect(openCounts(state)).toEqual([["Asha", 2], ["Ravi", 1]]);
    run({ type: "PhaseChange", to: "AuctionInput", referencePrice: must(price(100)), bandPercent: 5 }, marketBuy(4, 1, "Asha"), marketBuy(5, 1, "Mei"));
    expect(openCounts(state)).toEqual([["Asha", 3], ["Mei", 1], ["Ravi", 1]]);
    run(operatorCancels("Asha"));
    expect(openCounts(state)).toEqual([["Mei", 1], ["Ravi", 1]]);
  });
});

describe("what the page says", () => {
  it("has a sentence for every command and every answer, also if nothing has changed", () => {
    expect([halt, resume, cancelAll("Asha"), operatorCancels("Asha"), cancelEverybody].map((c) => describeStop(c as never))).toEqual([
      "Halt the market", "Resume trading", "Cancel all orders of Asha", "Operator cancels all orders of Asha", "Operator cancels all orders of everybody",
    ]);
    expect(
      [{ type: "Halted", since: 5 }, { type: "Resumed", since: 5 }, { type: "Resumed", since: null }, { type: "AllCancelled", orders: 0 }, { type: "AllCancelled", orders: 1 }, { type: "AllCancelled", orders: 2 }, { type: "CancelAllRejected", reason: "wrong phase" }].map((o) => describeStopped(o as never)),
    ).toEqual([
      "The market is halted since event 5", "Trading goes on. It was halted since event 5", "The market was not halted",
      "There was no open order to cancel", "1 order cancelled", "2 orders cancelled",
      "Nothing was cancelled: in this part of the auction only the operator can cancel orders",
    ]);
  });

  it("also about somebody who is disabled (D92)", () => {
    expect([disable("T-7K2M9QX4"), enable("T-7K2M9QX4")].map((c) => describeStop(c as never))).toEqual(["Disable T-7K2M9QX4", "Enable T-7K2M9QX4"]);
    expect([{ type: "Disabled", since: 5 }, { type: "Enabled", since: 5 }, { type: "Enabled", since: null }].map((o) => describeStopped(o as never))).toEqual([
      "This trader is disabled since event 5", "This trader may trade again. He was disabled since event 5", "This trader was not disabled",
    ]);
  });

  it("shows a long list of outputs shortened, and always its end, which has the number of all", () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    expect(shortened(list(4), 3)).toEqual({ first: [1, 2, 3, 4], more: 0, last: [] });
    expect(shortened(list(5), 3)).toEqual({ first: [1, 2, 3], more: 1, last: [5] });
    expect(shortened([])).toEqual({ first: [], more: 0, last: [] });
    const { first, more, last } = shortened(list(100_000));
    expect([first.length + more + last.length, first.length, last]).toEqual([100_000, SHOWN, [100_000]]);
  });
});
