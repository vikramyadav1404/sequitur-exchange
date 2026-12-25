// The tick ladder (D45) gives byte-identical results to the sorted array.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { makeLevelIndex, SortedLevels, TickLadder, type LevelIndex } from "../../src/book/levelIndex.js";
import { OrderBook } from "../../src/book/orderBook.js";
import { initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { stateHash } from "../../src/replay/replay.js";
import type { Price, SeqNo, Side } from "../../src/domain/types.js";
import { checkCommands, commandsArb, engineCommandsArb, propParams, showCommand } from "../gen/commands.js";
import { Ledger } from "../support/invariants.js";
import { LADDER_BAND } from "../support/builders.js";

describe("tick ladder vs sorted array (property)", () => {
  it("identical outputs and snapshots after every command; invariants hold on the ladder book", () => {
    checkCommands(commandsArb({}, 80), (cmds) => {
      const sorted = new OrderBook();
      const ladder = new OrderBook(LADDER_BAND);
      const ledger = new Ledger();
      cmds.forEach((cmd, i) => {
        const before = ladder.snapshot();
        const a = sorted.apply(cmd);
        const b = ladder.apply(cmd);
        if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`step ${i + 1} ${showCommand(cmd)}: outputs differ`);
        ledger.record(cmd, b, before);
        const problems = [...ledger.checkStep(cmd, b, before, ladder.snapshot()), ...ledger.check(ladder)];
        if (problems.length > 0) throw new Error(`step ${i + 1} ${showCommand(cmd)}: ${problems.join("; ")}`);
        expect(ladder.snapshot()).toEqual(sorted.snapshot());
      });
      expect(ladder.clone().snapshot()).toEqual(sorted.snapshot());
    });
  });

  it("the engine reaches the same state hash with either structure (risk config included)", () => {
    checkCommands(
      engineCommandsArb(60, true),
      (cmds) => {
        let a: EngineState = initialState();
        let b: EngineState = initialState({ kind: "ladder", lo: 99 as Price, hi: 101 as Price });
        cmds.forEach((c, i) => {
          const e = { seq: (i + 1) as SeqNo, ts: 0, command: c };
          const ra = stepInPlace(a, e);
          const rb = stepInPlace(b, e);
          expect(rb.outputs).toEqual(ra.outputs);
          a = ra.state;
          b = rb.state;
        });
        expect(stateHash(b)).toBe(stateHash(a));
      },
      propParams(150),
    );
  });
});

describe("LevelIndex implementations (unit)", () => {
  const walk = (ix: LevelIndex<string>) => {
    const out: number[] = [];
    ix.walk((p) => (out.push(p), true));
    return out;
  };
  const p = (n: number) => n as Price;

  it("ladder: best-first walk merges overflow above the band, the band, and overflow below", () => {
    for (const side of ["Buy", "Sell"] as const) {
      const ladder = new TickLadder<string>(side, p(10), p(20));
      const sorted = new SortedLevels<string>(side);
      for (const n of [15, 3, 25, 10, 20, 12, 30, 1]) {
        ladder.add(p(n), `L${n}`);
        sorted.add(p(n), `L${n}`);
      }
      expect(walk(ladder)).toEqual(walk(sorted));
      expect(ladder.size).toBe(8);
      expect(ladder.best()).toBe(side === "Buy" ? "L30" : "L1");
    }
  });

  it("ladder: when the best level empties, the next one is found across a gap; empty band falls back to overflow", () => {
    const l = new TickLadder<string>("Buy", p(10), p(20));
    for (const n of [19, 12, 5]) l.add(p(n), `L${n}`);
    expect(l.best()).toBe("L19");
    l.delete(p(19));
    expect(l.best()).toBe("L12");
    l.delete(p(12));
    expect([l.best(), l.size]).toEqual(["L5", 1]);
    l.delete(p(5));
    expect([l.best(), l.size, walk(l)]).toEqual([undefined, 0, []]);
    const a = new TickLadder<string>("Sell", p(10), p(20));
    for (const n of [11, 18]) a.add(p(n), `L${n}`);
    a.delete(p(11));
    expect(a.best()).toBe("L18");
    a.add(p(14), "L14");
    expect(a.best()).toBe("L14");
  });

  it("walk stops when the visitor says so; bad bands and missing levels are errors", () => {
    const l = new TickLadder<string>("Sell", p(10), p(20));
    for (const n of [5, 12, 15, 25]) l.add(p(n), `L${n}`);
    const seen: number[] = [];
    l.walk((x) => (seen.push(x), seen.length < 3));
    expect(seen).toEqual([5, 12, 15]);
    expect(() => l.delete(p(13))).toThrow("price level 13 missing from the ladder");
    expect(() => new SortedLevels<string>("Buy").delete(p(4))).toThrow("price level 4 missing from sorted prices");
    expect(() => new TickLadder<string>("Buy", p(5), p(4))).toThrow("bad ladder band [5, 4]");
    expect(() => new TickLadder<string>("Buy", p(0), p(4))).toThrow("bad ladder band [0, 4]");
  });

  it("the structure option picks the implementation; the band is validated; out-of-band prices never grow the slots", () => {
    expect(makeLevelIndex("Buy", { kind: "sorted" })).toBeInstanceOf(SortedLevels);
    expect(makeLevelIndex("Buy", { kind: "ladder", lo: p(1), hi: p(5) })).toBeInstanceOf(TickLadder);
    expect(new TickLadder<string>("Buy", p(1), p(1)).slotCount).toBe(1); // lo = 1 and lo = hi are fine
    expect(() => new TickLadder<string>("Buy", p(1.5), p(4))).toThrow("bad ladder band [1.5, 4]");
    expect(() => new TickLadder<string>("Buy", p(1), p(Number.NaN))).toThrow("bad ladder band [1, NaN]");
    const l = new TickLadder<string>("Sell", p(10), p(20));
    expect(l.slotCount).toBe(11);
    for (const n of [1, 9, 21, 500]) l.add(p(n), `L${n}`);
    expect([l.slotCount, l.size]).toEqual([11, 4]);
  });

  it("walk stops inside the overflow above the band without visiting the band", () => {
    const l = new TickLadder<string>("Buy", p(10), p(20));
    for (const n of [25, 15]) l.add(p(n), `L${n}`);
    const seen: number[] = [];
    l.walk((x) => (seen.push(x), false));
    expect(seen).toEqual([25]);
  });

  it("levels that go together leave what is left when they go one by one, in both structures (property, D89)", () => {
    const both = (side: Side) => [new SortedLevels<string>(side), new TickLadder<string>(side, p(10), p(30))];
    fc.assert(
      fc.property(fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { maxLength: 40, size: "max" }), fc.integer({ min: 0, max: 40 }), fc.constantFrom<Side>("Buy", "Sell"), (prices, n, side) => {
        const gone = prices.slice(0, n).sort((a, b) => (side === "Buy" ? b - a : a - b));
        both(side).forEach((together, i) => {
          const alone = both(side)[i] as LevelIndex<string>;
          for (const px of prices) (together.add(p(px), `L${px}`), alone.add(p(px), `L${px}`));
          together.deleteAll(gone.map(p));
          for (const px of gone) alone.delete(p(px));
          expect([walk(together), together.best(), together.size]).toEqual([walk(alone), alone.best(), alone.size]);
          for (const px of prices) expect(together.get(p(px))).toBe(gone.includes(px) ? undefined : `L${px}`);
          for (const px of gone) together.add(p(px), `again ${px}`); // and it can go on
          expect(walk(together)).toEqual([...prices].sort((a, b) => (side === "Buy" ? b - a : a - b)));
        });
      }),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 300) },
    );
  });

  it("levels that go together: a price that is not there, or that comes out of order, is an error and not a book with a hole", () => {
    for (const make of [() => new SortedLevels<string>("Buy"), () => new TickLadder<string>("Buy", p(100), p(200))]) {
      for (const gone of [[7, 5, 3], [5, 7], [5, 5]]) {
        const l = make();
        for (const n of [3, 4, 5, 6, 7].filter((n) => n !== 5 || gone.length < 3)) l.add(p(n), `L${n}`);
        expect(() => l.deleteAll(gone.map(p)), `${gone}`).toThrow(/^price level [57] missing from sorted prices$/);
      }
    }
  });

  it("random add/delete sequences: the ladder walks like the sorted array (property)", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 40 })), { maxLength: 80, size: "max" }), fc.boolean(), (ops, buy) => {
        const side = buy ? "Buy" : "Sell";
        const ladder = new TickLadder<string>(side, p(10), p(30));
        const sorted = new SortedLevels<string>(side);
        for (const [add, n] of ops) {
          const exists = sorted.get(p(n)) !== undefined;
          if (add && !exists) (ladder.add(p(n), `L${n}`), sorted.add(p(n), `L${n}`));
          if (!add && exists) (ladder.delete(p(n)), sorted.delete(p(n)));
          expect(walk(ladder)).toEqual(walk(sorted));
          expect(ladder.best()).toBe(sorted.best());
          expect(ladder.get(p(n))).toBe(sorted.get(p(n)));
        }
      }),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 300) },
    );
  });
});
