// SHRINKING (D48): make a failing plan as short as possible by dropping steps, so what is left is easy
// to read. The seed, the durability policy and the steps that stay are not changed.

import type { SimPlan, SimStep } from "./plan.js";
import { simulate } from "./simulator.js";

/**
 * Drop runs of steps, first half of them at once, then smaller and smaller runs, as long as the plan
 * still fails. In the result every step is needed: without any one of them the plan passes. (A different,
 * shorter list may exist; finding the shortest one would mean trying every combination.)
 */
export function shrink(plan: SimPlan, fails: (p: SimPlan) => boolean = (p) => simulate(p).failure !== undefined): SimPlan {
  if (!fails(plan)) return plan;
  let steps: readonly SimStep[] = plan.steps;
  let size = Math.max(1, Math.floor(steps.length / 2));
  for (;;) {
    let dropped = false;
    for (let at = 0; at < steps.length; ) {
      const shorter = [...steps.slice(0, at), ...steps.slice(at + size)];
      if (fails({ ...plan, steps: shorter })) {
        steps = shorter;
        dropped = true;
      } else {
        at += size;
      }
    }
    if (size > 1) size = Math.floor(size / 2);
    else if (!dropped) return { ...plan, steps };
  }
}
