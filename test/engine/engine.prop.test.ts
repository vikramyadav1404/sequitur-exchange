import { describe, expect, it } from "vitest";
import { initialState, SequenceError, step, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { stateHash } from "../../src/replay/replay.js";
import type { Command, SeqNo, SequencedEvent } from "../../src/domain/types.js";
import { checkCommands, commandsArb } from "../gen/commands.js";
import { buy, cancel } from "../support/builders.js";

const ev = (seq: number, command: Command): SequencedEvent => ({ seq: seq as SeqNo, ts: seq * 10, command });

function stateAfter(cmds: readonly Command[]): EngineState {
  let s = initialState();
  cmds.forEach((c, i) => (s = stepInPlace(s, ev(i + 1, c)).state));
  return s;
}

describe("engine sequencing", () => {
  it("accepts seq 1, 2, 3 in order", () => {
    let s = initialState();
    for (let i = 1; i <= 3; i++) s = step(s, ev(i, buy(i, 100, 1))).state;
    expect(s.lastSeq).toBe(3);
  });

  it("throws on a gap", () => {
    const s = step(initialState(), ev(1, buy(1, 100, 1))).state;
    expect(() => step(s, ev(3, buy(2, 100, 1)))).toThrow(SequenceError);
    expect(() => step(s, ev(3, buy(2, 100, 1)))).toThrow("expected seq 2, got 3");
  });

  it("throws on a duplicate seq", () => {
    const s = step(initialState(), ev(1, buy(1, 100, 1))).state;
    expect(() => step(s, ev(1, cancel(1)))).toThrow("expected seq 2, got 1");
  });

  it("throws if the first event is not seq 1", () => {
    expect(() => step(initialState(), ev(2, buy(1, 100, 1)))).toThrow("expected seq 1, got 2");
  });
});

describe("engine purity (property)", () => {
  it("step never changes its input state, and the same input gives the same output", () => {
    checkCommands(commandsArb(), (cmds) => {
      if (cmds.length === 0) return;
      const prefix = cmds.slice(0, -1);
      const last = cmds[cmds.length - 1] as Command;
      const s = stateAfter(prefix);
      const before = stateHash(s);
      const e = ev(prefix.length + 1, last);

      const r1 = step(s, e);
      const r2 = step(s, e);
      expect(stateHash(s)).toBe(before); // input untouched
      expect(r2.outputs).toEqual(r1.outputs);
      expect(stateHash(r2.state)).toBe(stateHash(r1.state));
    });
  });

  it("stepInPlace gives exactly the same results as step", () => {
    checkCommands(commandsArb(), (cmds) => {
      let pure = initialState();
      let inPlace = initialState();
      cmds.forEach((c, i) => {
        const a = step(pure, ev(i + 1, c));
        const b = stepInPlace(inPlace, ev(i + 1, c));
        expect(b.outputs).toEqual(a.outputs);
        pure = a.state;
        inPlace = b.state;
      });
      expect(stateHash(inPlace)).toBe(stateHash(pure));
    });
  });
});
