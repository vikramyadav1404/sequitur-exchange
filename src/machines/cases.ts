// WHAT IS TRIED (D61): with all rules nothing may go wrong, and without each single rule something has to.

import type { Bounds, Promised, Rule } from "./model.js";

/** Everything that can go wrong at least once, but not all of it together: that would be too much to try. */
export const LARGE: readonly Bounds[] = [
  { orders: 2, periods: 3, burnt: 1, restarts: 1, late: 0, changes: 1 },
  { orders: 1, periods: 4, burnt: 1, restarts: 0, late: 0, changes: 1 },
  { orders: 1, periods: 3, burnt: 2, restarts: 1, late: 0, changes: 1 },
  { orders: 1, periods: 3, burnt: 1, restarts: 0, late: 1, changes: 1 },
  { orders: 1, periods: 3, burnt: 1, restarts: 0, late: 0, changes: 2 },
];

/** One order and one change of the main, and nothing else happens. */
const LITTLE: Bounds = { orders: 1, periods: 2, burnt: 0, restarts: 0, late: 0, changes: 1 };

/** Which promise breaks without a rule, and how little is enough for that. */
export const WITHOUT: Readonly<Record<Rule, { readonly breaks: Promised; readonly max: Bounds }>> = {
  disk: { breaks: "stays", max: { ...LITTLE, restarts: 1 } },
  own: { breaks: "stays", max: { ...LITTLE, periods: 4 } },
  shown: { breaks: "seen", max: LITTLE },
  higher: { breaks: "stays", max: { ...LITTLE, changes: 2 } },
  lock: { breaks: "stays", max: LITTLE },
  first: { breaks: "stays", max: LITTLE },
  again: { breaks: "stays", max: { ...LITTLE, burnt: 1 } },
  newest: { breaks: "stays", max: { ...LITTLE, periods: 3 } },
  one: { breaks: "stays", max: LITTLE },
  late: { breaks: "stays", max: { ...LITTLE, late: 1 } },
  empty: { breaks: "stays", max: { ...LITTLE, burnt: 1 } },
  both: { breaks: "stays", max: { ...LITTLE, burnt: 1 } },
  number: { breaks: "once", max: LITTLE },
};

/** For example "1 order, 3 periods, 1 burnt machine". */
export function inWords(max: Bounds): string {
  const some = (n: number, one: string, many = `${one}s`): string[] => (n === 0 ? [] : [`${n} ${n === 1 ? one : many}`]);
  const together = max.changes === 2 ? ["2 changes of the main at the same time"] : [];
  return [...some(max.orders, "order"), ...some(max.periods, "period"), ...some(max.burnt, "burnt machine"), ...some(max.restarts, "restart"), ...some(max.late, "slow message"), ...together].join(", ");
}
