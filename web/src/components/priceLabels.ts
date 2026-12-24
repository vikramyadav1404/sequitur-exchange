/** The prices beside the chart: the highest, one in the middle, the lowest. If some of them are the same price, it is there once. */
export function priceLabels(lowest: number, highest: number): number[] {
  return [...new Set([highest, Math.round((highest + lowest) / 2), lowest])];
}
