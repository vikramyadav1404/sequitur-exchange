// Who was the aggressor of a fill. Shared by the feeds, the risk gate and the positions projection.

import type { EngineCommand, Fill, Output, Side } from "./types.js";

/** Side of the order that traded as a taker in this event: the new order, or the amended order. */
export function commandSide(cmd: EngineCommand, outputs: readonly Output[]): Side | undefined {
  if (cmd.type === "Amend") return outputs.find((o) => o.type === "Amended")?.side;
  return "side" in cmd ? cmd.side : undefined;
}

/** "Auction" for an uncross fill (no aggressor, D43); otherwise the taker's side. */
export function fillAggressor(fill: Fill, side: Side | undefined, cmdType: string): Side | "Auction" {
  if (fill.auction === true) return "Auction";
  if (side === undefined) throw new Error(`a ${cmdType} produced a Fill without an aggressor`); // impossible by construction
  return side;
}
