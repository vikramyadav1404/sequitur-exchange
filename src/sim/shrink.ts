// SHRINKING (D48): make a failing list as short as possible by dropping items, so what is left is easy to read.

import type { SimPlan } from "./plan.js";
import { simulate, type SimResult } from "./simulator.js";

/**
 * Drop runs of items, first half of them at once, then smaller and smaller runs, as long as the list still
 * fails. In the result every item is needed: without any one of them the list passes. (A different, shorter list
 * may exist; finding the shortest one would mean trying every combination.) A list that passes is not changed.
 */
export function shrinkList<T>(list: readonly T[], fails: (items: readonly T[]) => boolean): readonly T[] {
  if (!fails(list)) return list;
  let items = list;
  let size = Math.max(1, Math.floor(items.length / 2));
  for (;;) {
    let dropped = false;
    for (let at = 0; at < items.length; ) {
      const shorter = [...items.slice(0, at), ...items.slice(at + size)];
      if (fails(shorter)) {
        items = shorter;
        dropped = true;
      } else {
        at += size;
      }
    }
    if (size > 1) size = Math.floor(size / 2);
    else if (!dropped) return items;
  }
}

/** Drop steps of a failing plan. The seed, the durability policy and the steps that stay are not changed. */
export function shrink(plan: SimPlan, fails: (p: SimPlan) => boolean = (p) => simulate(p).failure !== undefined): SimPlan {
  const steps = shrinkList(plan.steps, (left) => fails({ ...plan, steps: left }));
  return steps === plan.steps ? plan : { ...plan, steps };
}

/** The same, but every shorter plan must also fail in the same way: with the same reason, apart from numbers and hashes. */
export function shrinkAlike(plan: SimPlan, run: (p: SimPlan) => SimResult): SimPlan {
  const kind = (p: SimPlan) => run(p).failure?.reason.replace(/"[0-9a-f]{64}"|\d/g, "");
  const want = kind(plan);
  return want === undefined ? plan : shrink(plan, (p) => kind(p) === want);
}
