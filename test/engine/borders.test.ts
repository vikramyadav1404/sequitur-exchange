// The smallest and the largest numbers: what gets into the engine, and what the engine does with it.

import { describe, expect, it } from "vitest";
import { initialState, SequenceError, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { crc32 } from "../../src/log/crc32.js";
import { parseEventLine } from "../../src/log/eventLog.js";
import { canonicalState, stateHash } from "../../src/replay/replay.js";
import type { EngineCommand, Output, SeqNo } from "../../src/domain/types.js";
import { filledAgain } from "../../src/sim/amendMix.js";
import { amend, buy, cancel, sell } from "../support/builders.js";

const MAX = Number.MAX_SAFE_INTEGER;

/** A record as text with the right checksum, so that only the number in it can be wrong. */
function record(command: string): string {
  const body = `{"v":3,"seq":1,"ts":0,"command":${command}}`;
  return `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
}
const WHO = `"participant":"alice","side":"Buy"`;
const FIELDS: Record<string, (value: string) => string> = {
  "NewLimit.orderId": (v) => `{"type":"NewLimit","orderId":${v},${WHO},"price":1,"qty":1}`,
  "NewLimit.price": (v) => `{"type":"NewLimit","orderId":1,${WHO},"price":${v},"qty":1}`,
  "NewLimit.qty": (v) => `{"type":"NewLimit","orderId":1,${WHO},"price":1,"qty":${v}}`,
  "NewIOC.price": (v) => `{"type":"NewIOC","orderId":1,${WHO},"price":${v},"qty":1}`,
  "NewFOK.qty": (v) => `{"type":"NewFOK","orderId":1,${WHO},"price":1,"qty":${v}}`,
  "NewMarket.qty": (v) => `{"type":"NewMarket","orderId":1,${WHO},"qty":${v}}`,
  "Cancel.orderId": (v) => `{"type":"Cancel","orderId":${v}}`,
  "Amend.newPrice": (v) => `{"type":"Amend","orderId":1,"newPrice":${v}}`,
  "Amend.newTotalQty": (v) => `{"type":"Amend","orderId":1,"newTotalQty":${v}}`,
  "Amend.newQty": (v) => `{"type":"Amend","orderId":1,"newQty":${v}}`,
  "ConfigSet.collarTicks": (v) => `{"type":"ConfigSet","config":{"collarTicks":${v}}}`,
  "ConfigSet.maxOrderQty": (v) => `{"type":"ConfigSet","config":{"maxOrderQty":${v}}}`,
  "ConfigSet.maxAbsPosition": (v) => `{"type":"ConfigSet","config":{"maxAbsPosition":${v}}}`,
  "AuctionInput.referencePrice": (v) => `{"type":"PhaseChange","to":"AuctionInput","referencePrice":${v},"bandPercent":1}`,
  "AuctionRandomClose.window": (v) => `{"type":"PhaseChange","to":"AuctionRandomClose","seed":1,"window":${v}}`,
};

function run(commands: readonly EngineCommand[]): { state: EngineState; outputs: Output[][] } {
  let state = initialState();
  const outputs = commands.map((command, i) => {
    const r = stepInPlace(state, { seq: (i + 1) as SeqNo, ts: 0, command });
    state = r.state;
    return r.outputs;
  });
  return { state, outputs };
}

describe("numbers at the borders", () => {
  it("every number of every command is a whole one from 1 to 2^53 - 1, or the record is refused", () => {
    for (const [field, make] of Object.entries(FIELDS)) {
      for (const v of ["1", "1.0", "1e0", String(MAX - 1), String(MAX)]) expect(parseEventLine(record(make(v))).ok, `${field} = ${v}`).toBe(true);
      for (const v of ["0", "-0", "-1", "1.5", "9007199254740992", "1e999", '"1"', "null", "true"]) expect(parseEventLine(record(make(v))).ok, `${field} = ${v}`).toBe(false);
    }
  });

  it("what an order has filled is counted up to the largest number and no further, and an amend that asks for that much ends the order (D87)", () => {
    const commands = filledAgain();
    const before = run(commands.slice(0, -1));
    expect(before.outputs.flat().filter((o) => o.type === "Rejected")).toEqual([]);
    expect(canonicalState(before.state)).toMatch(new RegExp(`,"filled":\\[\\[1,${MAX}\\]\\]\\}$`));
    const { outputs, state } = run(commands);
    expect(outputs.at(-1)).toEqual([{ type: "Cancelled", orderId: 1, remainingQty: MAX - 17, byAmend: true }]);
    expect(Object.fromEntries(state.risk.positions)).toEqual({ alice: 17, bob: -17 });
  });

  it("orders for the largest quantity at the smallest and the largest price trade exactly", () => {
    for (const price of [1, MAX]) {
      const { state, outputs } = run([sell(1, price, MAX, "alice"), buy(2, price, MAX - 1, "bob"), amend(1, { price: MAX }), buy(3, MAX, MAX, "carol")]);
      expect(outputs[1]?.[1]).toEqual({ type: "Fill", makerId: 1, takerId: 2, price, qty: MAX - 1 });
      expect(outputs[3]?.[1]).toEqual({ type: "Fill", makerId: 1, takerId: 3, price: MAX, qty: 1 });
      expect(state.book.snapshot().bids).toEqual([{ price: MAX, orders: [{ orderId: 3, qty: MAX - 1, participant: "carol" }] }]);
      expect(Object.fromEntries(state.risk.positions)).toEqual({ alice: -MAX, bob: MAX - 1, carol: 1 });
    }
  });

  it("the last event number is 2^53 - 1: that event is taken, and then there is no other", () => {
    const nearly = { ...run([buy(1, 100, 5)]).state, lastSeq: (MAX - 1) as SeqNo };
    const { state } = stepInPlace(nearly, { seq: MAX as SeqNo, ts: 0, command: cancel(1) });
    expect(state.lastSeq).toBe(MAX);
    const before = canonicalState(state);
    for (const seq of [MAX, MAX + 1, 1, 0]) expect(() => stepInPlace(state, { seq: seq as SeqNo, ts: 0, command: buy(2, 100, 5) }), String(seq)).toThrow();
    expect(() => stepInPlace(state, { seq: 1 as SeqNo, ts: 0, command: buy(2, 100, 5) })).toThrow(SequenceError);
    expect(canonicalState(state)).toBe(before);
  });
});

describe("long histories of a small book", () => {
  it("an order that is amended thousands of times is still one order, with its last price and quantity", () => {
    const commands: EngineCommand[] = [buy(1, 100, 5, "alice"), buy(2, 100, 7, "bob")];
    for (let i = 0; i < 6000; i++) commands.push(amend(1, i % 3 === 0 ? { price: 90 + (i % 20) } : { qty: 1 + (i % 11) }));
    commands.push(amend(1, { price: 95, qty: 3 }));
    const { state, outputs } = run(commands);
    expect(outputs.slice(2).every((o) => o.length === 1 && o[0]?.type === "Amended")).toBe(true);
    // The history leaves nothing behind but the number of the last event.
    const short = run([buy(1, 95, 3, "alice"), buy(2, 100, 7, "bob")]).state;
    expect(canonicalState(state).replace(`"lastSeq":${commands.length}`, `"lastSeq":2`)).toBe(canonicalState(short));
  });

  it("thousands of orders that come and go leave an empty book, and their ids stay used", () => {
    const N = 5000;
    const commands: EngineCommand[] = [];
    for (let id = 1; id <= N; id++) {
      commands.push(id % 2 === 0 ? buy(id, 90 + (id % 9), 1 + (id % 5), "alice") : sell(id, 101 + (id % 9), 1 + (id % 5), "bob"));
      if (id > 10) commands.push(cancel(id - 10));
    }
    for (let id = N - 9; id <= N; id++) commands.push(cancel(id));
    const { state, outputs } = run(commands);
    expect(outputs.flat().filter((o) => o.type === "Rejected")).toEqual([]);
    expect(state.book.restingCount()).toBe(0);
    const again = stepInPlace(state, { seq: (commands.length + 1) as SeqNo, ts: 0, command: buy(1, 90, 1) });
    expect(again.outputs).toEqual([{ type: "Rejected", orderId: 1, reason: "duplicate orderId" }]);
    expect(stateHash(run(commands).state)).toBe(stateHash(run(commands).state));
  });
});
