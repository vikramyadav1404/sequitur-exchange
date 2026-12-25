// Properties of the simulation (D48): the durable exchange keeps its promises on every seed, a seed
// always gives the same run, and shrinking keeps exactly the steps a failure needs.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { chained, growing, planFor, type SimStep } from "../../src/sim/plan.js";
import { shrink } from "../../src/sim/shrink.js";
import { simulate } from "../../src/sim/simulator.js";

const seedArb = fc.integer({ min: 1, max: 0xffffffff });
const runs = (n: number) => ({ numRuns: Number(process.env["PROP_RUNS"] ?? n) });

describe("simulation (properties)", { timeout: 600_000 }, () => {
  it("the durable exchange keeps its promises under every seeded mix of commands and faults", () => {
    fc.assert(
      fc.property(seedArb, fc.integer({ min: 1, max: 300 }), (seed, steps) => {
        const { failure } = simulate(planFor(seed, steps));
        if (failure !== undefined) throw new Error(`step ${failure.step}: ${failure.reason}\nrun it again: npm run sim -- --seed ${seed} --steps ${steps} --trace`);
      }),
      runs(150),
    );
  });

  it("the same with marks between the snapshots and with snapshots in lines (D69)", () => {
    fc.assert(
      fc.property(seedArb, fc.integer({ min: 1, max: 300 }), (seed, steps) => {
        const { failure } = simulate(growing(planFor(seed, steps)));
        if (failure !== undefined) throw new Error(`step ${failure.step}: ${failure.reason}\nrun it again: npm run sim -- --seed ${seed} --steps ${steps} --growing --trace`);
      }),
      runs(150),
    );
  });

  it("the same with a chain over the log (D97): no crash makes it look as if somebody had changed the log, and no head is ahead of it", () => {
    fc.assert(
      fc.property(seedArb, fc.integer({ min: 1, max: 300 }), fc.boolean(), (seed, steps, isGrowing) => {
        const plan = planFor(seed, steps);
        const { failure } = simulate(chained(isGrowing ? growing(plan) : plan));
        if (failure !== undefined) throw new Error(`step ${failure.step}: ${failure.reason}\nrun it again: npm run sim -- --seed ${seed} --steps ${steps}${isGrowing ? " --growing" : ""} --chain --trace`);
      }),
      runs(200),
    );
  });

  it("the same seed gives the same run, line by line", () => {
    fc.assert(
      fc.property(seedArb, (seed) => {
        const run = () => {
          const lines: string[] = [];
          const r = simulate(planFor(seed, 60), (l) => lines.push(l));
          return { lines, r };
        };
        expect(run()).toEqual(run());
      }),
      runs(30),
    );
  });

  it("any part of a plan is a valid plan, so dropping steps never causes a failure by itself", () => {
    fc.assert(
      fc.property(seedArb, fc.array(fc.boolean(), { minLength: 80, maxLength: 80 }), (seed, keep) => {
        const p = planFor(seed, 80);
        expect(simulate({ ...p, steps: p.steps.filter((_, i) => keep[i]) }).failure).toBeUndefined();
      }),
      runs(100),
    );
  });

  it("shrink tries again when dropping a later step makes an earlier one unnecessary", () => {
    const [a, b]: SimStep[] = [{ kind: "restart" }, { kind: "snapshot" }];
    const p = { ...planFor(1, 0), steps: [a, b].filter((s) => s !== undefined) };
    expect(shrink(p, (q) => !(q.steps.length === 1 && q.steps[0] === b)).steps).toEqual([]);
  });

  it("shrink keeps exactly the steps a failure needs, in order, and leaves a passing plan alone", () => {
    fc.assert(
      fc.property(fc.array(fc.boolean(), { maxLength: 60, size: "max" }), (needed) => {
        const steps = needed.map((_, i): SimStep => ({ kind: "failFsync", nth: i }));
        const need = steps.filter((_, i) => needed[i]);
        const p = { ...planFor(1, 0), steps };
        expect(shrink(p, (q) => need.every((s) => q.steps.includes(s))).steps).toEqual(need);
        expect(shrink(p, () => false)).toBe(p);
      }),
      runs(100),
    );
  });
});
