// What `stepInPlace` may change and what it may not (D79). Performance is measured by `npm run bench:engine`; these tests only make sure that the
// work that was found to be too much is not done again, without looking at a clock.

import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SortedLevels } from "../../src/book/levelIndex.js";
import type { EngineCommand, OrderId, ParticipantId, SeqNo, SequencedEvent, Side } from "../../src/domain/types.js";
import { initialState, step, stepInPlace } from "../../src/engine/engine.js";
import { canonicalState } from "../../src/replay/replay.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { randomCommands } from "../../src/sim/logText.js";
import { buy, cancelled, sell } from "../support/builders.js";

const event = (seq: number, command: EngineCommand): SequencedEvent => ({ seq: seq as SeqNo, ts: 0, command });

describe("a state that is changed in place", () => {
  it("keeps its positions in one map: a trade is not work for every trader", () => {
    let state = initialState();
    const { positions } = state.risk;
    [sell(1, 100, 5, "a"), buy(2, 100, 3, "b"), buy(3, 100, 2, "a")].forEach((c, i) => (state = stepInPlace(state, event(i + 1, c)).state));
    expect(state.risk.positions).toBe(positions);
    expect(positions.size).toBeGreaterThan(0);
  });

  it("a mass cancel for one participant, and the check of his position limit, look at nobody else's orders, however many there are (D89)", () => {
    let state = initialState();
    const orders = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? buy(i + 1, 90 + (i % 7), 1, `m${i % 5}`) : sell(i + 1, 101 + (i % 7), 1, `m${i % 5}`)));
    const limit: EngineCommand = { type: "ConfigSet", config: { maxAbsPosition: 8 } };
    [...orders, buy(61, 93, 2, "asha"), sell(62, 104, 3, "asha"), buy(63, 95, 4, "asha"), limit].forEach((c, i) => (state = stepInPlace(state, event(i + 1, c)).state));
    // Whoever looks for the orders of one participant has to ask each order whose it is, or on which side it is.
    const seen = new Set<OrderId>();
    for (const node of (Reflect.get(state.book, "byId") as Map<OrderId, { orderId: OrderId; participant: ParticipantId; side: Side }>).values()) {
      for (const [key, value] of Object.entries({ participant: node.participant, side: node.side })) Object.defineProperty(node, key, { get: () => (seen.add(node.orderId), value) });
    }
    const next = (command: EngineCommand) => {
      seen.clear();
      const r = stepInPlace(state, event(state.lastSeq + 1, command));
      state = r.state;
      return [r.outputs, [...seen].sort((a, b) => a - b)];
    };
    expect(next(buy(64, 80, 3, "asha"))).toEqual([[{ type: "Rejected", orderId: 64, reason: "risk: position limit" }], [61, 62, 63]]); // 2 and 4 lots are open
    expect(next(buy(64, 80, 2, "asha"))).toEqual([[{ type: "Accepted", orderId: 64 }], [61, 62, 63]]);
    expect(next({ type: "CancelAll", participant: "asha" as ParticipantId })).toEqual([[cancelled(63, 4), cancelled(61, 2), cancelled(64, 2), cancelled(62, 3), { type: "AllCancelled", orders: 4 }], [61, 62, 63]]);
  });

  it("a mass cancel goes through the prices of each side once, and not once for every price that it leaves empty (D89)", () => {
    const [alone, together] = [vi.spyOn(SortedLevels.prototype, "delete"), vi.spyOn(SortedLevels.prototype, "deleteAll")];
    onTestFinished(() => void vi.restoreAllMocks());
    for (const stop of [{ type: "CancelAll", participant: "a" }, { type: "OperatorCancel", everybody: true }] as EngineCommand[]) {
      let state = initialState();
      const orders = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? buy : sell)(i + 1, i % 2 === 0 ? 50 - i : 60 + i, 1, i % 3 === 0 ? "a" : "b"));
      [...orders, stop].forEach((c, i) => (state = stepInPlace(state, event(i + 1, c)).state));
      expect(alone).not.toHaveBeenCalled();
      expect(together.mock.calls.map(([prices]) => prices.length)).toEqual("everybody" in stop ? [20, 20] : [7, 7]);
      together.mockClear();
    }
  });

  it("`step` leaves the old state as it was, also its positions, and gives the same new one (random commands)", () => {
    for (const make of [randomCommands, amendMix, haltMix, (seed: number, n: number) => haltMix(seed, n, true)]) for (let seed = 1; seed <= 10; seed++) {
      let [pure, fast] = [initialState(), initialState()];
      const before: [ReturnType<typeof initialState>, string][] = [];
      make(seed, 80).forEach((c, i) => {
        before.push([pure, canonicalState(pure)]);
        const [p, f] = [step(pure, event(i + 1, c)), stepInPlace(fast, event(i + 1, c))];
        expect(p.outputs).toEqual(f.outputs);
        [pure, fast] = [p.state, f.state];
        expect(canonicalState(pure)).toBe(canonicalState(fast));
      });
      for (const [state, text] of before) expect(canonicalState(state)).toBe(text);
    }
  });
});
