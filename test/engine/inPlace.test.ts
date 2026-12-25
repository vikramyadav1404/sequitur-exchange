// What `stepInPlace` may change and what it may not (D79). Performance is measured by `npm run bench:engine`; these tests only make sure that the
// work that was found to be too much is not done again, without looking at a clock.

import { describe, expect, it } from "vitest";
import type { EngineCommand, SeqNo, SequencedEvent } from "../../src/domain/types.js";
import { initialState, step, stepInPlace } from "../../src/engine/engine.js";
import { canonicalState } from "../../src/replay/replay.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { randomCommands } from "../../src/sim/logText.js";
import { buy, sell } from "../support/builders.js";

const event = (seq: number, command: EngineCommand): SequencedEvent => ({ seq: seq as SeqNo, ts: 0, command });

describe("a state that is changed in place", () => {
  it("keeps its positions in one map: a trade is not work for every trader", () => {
    let state = initialState();
    const { positions } = state.risk;
    [sell(1, 100, 5, "a"), buy(2, 100, 3, "b"), buy(3, 100, 2, "a")].forEach((c, i) => (state = stepInPlace(state, event(i + 1, c)).state));
    expect(state.risk.positions).toBe(positions);
    expect(positions.size).toBeGreaterThan(0);
  });

  it("`step` leaves the old state as it was, also its positions, and gives the same new one (random commands)", () => {
    for (const make of [randomCommands, amendMix, haltMix]) for (let seed = 1; seed <= 10; seed++) {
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
