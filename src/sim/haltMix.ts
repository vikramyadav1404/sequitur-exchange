// MARKETS THAT ARE HALTED, AND ORDERS THAT ARE CANCELLED ALL AT ONCE (D88). In the other random markets most of the time is continuous trading.
// Here it is about what comes together seldom: a halt in every phase, an auction that is due while nothing may trade, orders of all kinds that
// somebody cancels together, and all of it again right after it. If somebody asks for it, the operator also disables traders and enables them (D92).

import { transitionAllowed } from "../auction/phase.js";
import { assertNever, orderId, participantId, PHASE_NAMES, price, qty, type EngineCommand, type ParticipantId, type PhaseName, type Side } from "../domain/types.js";
import { valid } from "./commands.js";
import { Rand } from "./rand.js";

const KINDS = [
  [42, "limit"],
  [10, "market"],
  [3, "ioc"],
  [7, "cancel"],
  [7, "amend"],
  [12, "phase"],
  [7, "halt"],
  [5, "own"],
  [4, "operator"],
  [2, "everybody"],
  [1, "config"],
] as const;
const TRADERS = 4;
const NEXT: Record<PhaseName, PhaseName> = {
  PreOpen: "Continuous",
  Continuous: "AuctionInput",
  AuctionInput: "AuctionNoCancel",
  AuctionNoCancel: "AuctionRandomClose",
  AuctionRandomClose: "Closed",
  Closed: "PreOpen",
};

/** `count` commands; the same seed always gives the same ones. Without `disables` they are the same as ever. */
export function haltMix(seed: number, count: number, disables = false): EngineCommand[] {
  const rand = new Rand(seed);
  let last = 0;
  let phase: PhaseName = "Continuous"; // where the market should be by now. An auction may have closed by itself, or it could not be closed
  let halted = false;
  const out = new Set<ParticipantId>(); // who is disabled

  const px = () => valid(price(rand.int(96, 104)));
  const lots = () => valid(qty(rand.int(1, 9)));
  const who = (): ParticipantId => valid(participantId(`T${rand.int(1, TRADERS)}`));
  const fresh = () => ({ orderId: valid(orderId(++last)), participant: who(), side: rand.pick<Side>(["Buy", "Sell"]) });
  const earlier = () => valid(orderId(last === 0 ? 1 : rand.int(Math.max(1, last - 20), last)));

  const command = (): EngineCommand => {
    // A halt ends after some commands, and the market does not stay long where no orders are taken.
    if (halted && rand.chance(12)) {
      halted = false;
      return { type: "Resume" };
    }
    // Whoever is disabled comes back after some commands. Now and then it is said twice, or about somebody whom it does not concern.
    if (disables && rand.chance(out.size > 0 ? 12 : 5)) {
      const participant = out.size > 0 && rand.chance(60) ? rand.pick([...out]) : who();
      const type = rand.chance(out.has(participant) ? 85 : 10) ? "Enable" : "Disable";
      if (type === "Enable") out.delete(participant);
      else out.add(participant);
      return { type, participant };
    }
    const kind = (phase === "PreOpen" || phase === "Closed") && rand.chance(35) ? "phase" : rand.weighted(KINDS);
    switch (kind) {
      case "limit":
        return { type: "NewLimit", ...fresh(), price: px(), qty: lots() };
      case "market":
        return { type: "NewMarket", ...fresh(), qty: lots() };
      case "ioc":
        return { type: "NewIOC", ...fresh(), price: px(), qty: lots() };
      case "cancel":
        return { type: "Cancel", orderId: earlier() };
      case "amend":
        return { type: "Amend", orderId: earlier(), newTotalQty: lots(), ...(rand.chance(50) ? { newPrice: px() } : {}) };
      case "halt": {
        const type = rand.chance(85) ? "Halt" : "Resume"; // also a second one of the same kind
        halted = type === "Halt";
        return { type };
      }
      case "own":
        return { type: "CancelAll", participant: who() };
      case "operator":
        return { type: "OperatorCancel", participant: who() };
      case "everybody":
        return { type: "OperatorCancel", everybody: true };
      case "config":
        return { type: "ConfigSet", config: rand.chance(50) ? {} : { maxOrderQty: rand.int(3, 9), maxAbsPosition: rand.int(5, 40) } };
      case "phase": {
        const to = rand.chance(15) ? rand.pick(PHASE_NAMES) : rand.chance(20) && phase.startsWith("Auction") ? "Closed" : NEXT[phase];
        if (transitionAllowed(phase, to)) phase = to;
        if (to === "AuctionInput") return { type: "PhaseChange", to, referencePrice: valid(price(100)), bandPercent: rand.int(2, 10) };
        if (to === "AuctionRandomClose") return { type: "PhaseChange", to, seed: rand.int(0, 1000), window: rand.int(1, 8) };
        return { type: "PhaseChange", to };
      }
      default:
        return assertNever(kind);
    }
  };
  return Array.from({ length: count }, command);
}
