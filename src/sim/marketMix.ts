// ANOTHER MIX OF RANDOM COMMANDS (D71), next to the one in src/sim/commands.ts. Its markets differ from each other: narrow or wide
// prices, few or many traders, small or large orders. Limits come and go in the middle and are often lowered below what somebody
// already has, whole days run from the pre-open to the close, and a part of the orders has no participant of its own ("legacy").

import { transitionAllowed } from "../auction/phase.js";
import { assertNever, LEGACY_PARTICIPANT, orderId, participantId, PHASE_NAMES, price, qty, STP_MODES, type EngineCommand, type ParticipantId, type PhaseName, type RiskConfig, type StpMode } from "../domain/types.js";
import { valid } from "./commands.js";
import { Rand } from "./rand.js";

const MIDDLE = 100;
const NEXT: Record<PhaseName, PhaseName> = {
  PreOpen: "Continuous",
  Continuous: "AuctionInput",
  AuctionInput: "AuctionNoCancel",
  AuctionNoCancel: "AuctionRandomClose",
  AuctionRandomClose: "Closed",
  Closed: "PreOpen",
};
type Kind = "limit" | "postOnly" | "market" | "ioc" | "fok" | "cancel" | "amend" | "duplicate" | "config" | "phase";
const KINDS: readonly (readonly [number, Kind])[] = [
  [44, "limit"],
  [6, "postOnly"],
  [7, "market"],
  [6, "ioc"],
  [6, "fok"],
  [10, "cancel"],
  [12, "amend"],
  [2, "duplicate"],
  [3, "config"],
  [3, "phase"],
];

/**
 * `count` commands; the same seed always gives the same ones. `lots` multiplies every quantity and every limit on lots. `whole`: as in
 * src/sim/commands.ts.
 */
export function marketMix(seed: number, count: number, lots = 1, whole = false): EngineCommand[] {
  const rand = new Rand(seed);
  const wide = rand.pick([2, 10, 40]);
  const most = rand.pick([4, 20, 300]);
  const traders = rand.pick([2, 4, 12]);
  let last = 0;
  let phase: PhaseName = "Continuous";

  const px = () => valid(price(rand.int(MIDDLE - wide, MIDDLE + wide)));
  const q = (times = 1) => valid(qty(rand.int(1, most) * times * lots));
  const who = (): ParticipantId => (rand.chance(2) ? LEGACY_PARTICIPANT : valid(participantId(`T${rand.int(1, traders)}`)));
  const side = () => rand.pick(["Buy", "Sell"] as const);
  const stp = (): { stp?: StpMode } => (rand.chance(50) ? {} : { stp: rand.pick(STP_MODES) });
  const fresh = () => ({ orderId: valid(orderId(++last)), participant: who(), side: side() });
  /** One of the last 60 ids, and now and then one that was never used. */
  const earlier = () => valid(orderId(last === 0 || rand.chance(3) ? 999_999 : rand.int(Math.max(1, last - 60), last)));
  const config = (): RiskConfig => ({
    ...(rand.chance(40) ? { collarTicks: rand.int(1, wide) } : {}),
    ...(rand.chance(40) ? { maxOrderQty: rand.int(1, most) * lots } : {}),
    ...(rand.chance(65) ? { maxAbsPosition: rand.int(1, most * 3) * lots } : {}),
    ...(rand.chance(30) ? { overrides: [{ participant: valid(participantId(`T${rand.int(1, traders)}`)), maxAbsPosition: rand.int(1, most * 2) * lots }] } : {}),
  });

  const command = (kind: Kind): EngineCommand => {
    switch (kind) {
      case "limit":
        return { type: "NewLimit", ...fresh(), price: px(), qty: q(), ...stp() };
      case "postOnly":
        return { type: "NewLimit", ...fresh(), price: px(), qty: q(), postOnly: true, ...stp() };
      case "market":
        return { type: "NewMarket", ...fresh(), qty: q(rand.pick([1, 5])), ...stp() };
      case "ioc":
        return { type: "NewIOC", ...fresh(), price: px(), qty: q(), ...stp() };
      case "fok":
        return { type: "NewFOK", ...fresh(), price: px(), qty: q(rand.pick([1, 3])), ...stp() };
      case "duplicate":
        return { type: "NewLimit", ...fresh(), orderId: earlier(), price: px(), qty: q() };
      case "cancel":
        return { type: "Cancel", orderId: earlier() };
      case "amend": {
        const what = rand.pick(["price", "qty", "both"] as const);
        const id = earlier();
        const change = { type: "Amend" as const, orderId: id, ...(what === "qty" ? {} : { newPrice: px() }) };
        if (what === "price") return change;
        const n = q();
        if (!whole || id % 2 !== 0) return { ...change, newQty: n };
        return { ...change, newTotalQty: id % 4 === 0 ? n : valid(qty(Math.ceil(n / lots / 4) * lots)) }; // small ones: some orders have filled that much already
      }
      case "config":
        return { type: "ConfigSet", config: config() };
      case "phase": {
        const to = rand.chance(15) ? rand.pick(PHASE_NAMES) : NEXT[phase];
        if (transitionAllowed(phase, to)) phase = to;
        if (to === "AuctionInput") return { type: "PhaseChange", to, referencePrice: px(), bandPercent: rand.int(1, 100) };
        if (to === "AuctionRandomClose") return { type: "PhaseChange", to, seed: rand.int(0, 0xffffffff), window: rand.int(1, 12) };
        return { type: "PhaseChange", to };
      }
      default:
        return assertNever(kind);
    }
  };
  // Where orders are refused the market does not stay long.
  const waits = () => (phase === "PreOpen" || phase === "Closed") && rand.chance(40);
  return Array.from({ length: count }, () => command(waits() ? "phase" : rand.weighted(KINDS)));
}
