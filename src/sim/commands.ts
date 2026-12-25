// SEEDED COMMAND STREAM for the simulator (D48): every command type the log can hold, with prices in a
// narrow range so orders cross, and ids that point back at earlier orders.

import {
  assertNever,
  orderId,
  participantId,
  PHASE_NAMES,
  price,
  qty,
  STP_MODES,
  type EngineCommand,
  type OrderId,
  type ParticipantId,
  type PhaseChange,
  type PhaseName,
  type Result,
  type RiskConfig,
  type Side,
  type StpMode,
} from "../domain/types.js";
import { transitionAllowed } from "../auction/phase.js";
import type { Rand } from "./rand.js";

type Kind = "limit" | "postOnly" | "market" | "ioc" | "fok" | "cancel" | "amend" | "duplicate" | "config" | "phase";

const KINDS: readonly (readonly [number, Kind])[] = [
  [40, "limit"],
  [6, "postOnly"],
  [6, "market"],
  [6, "ioc"],
  [6, "fok"],
  [14, "cancel"],
  [10, "amend"],
  [3, "duplicate"],
  [3, "config"],
  [2, "phase"],
];

type Stop = "Halt" | "Resume" | "CancelAll" | "OperatorCancel";
const IN_A_HALT: readonly (readonly [number, Stop])[] = [[60, "Resume"], [10, "Halt"], [15, "CancelAll"], [15, "OperatorCancel"]];
const NOT_IN_A_HALT: readonly (readonly [number, Stop])[] = [[45, "Halt"], [5, "Resume"], [35, "CancelAll"], [15, "OperatorCancel"]];

const PARTICIPANTS = ["P1", "P2", "P3", "P4"] as const;
const REFERENCE_PRICE = 100;

/** The usual next phase; the source follows this cycle so auctions really run. */
const NEXT_PHASE: Record<PhaseName, PhaseName> = {
  PreOpen: "Continuous",
  Continuous: "AuctionInput",
  AuctionInput: "AuctionNoCancel",
  AuctionNoCancel: "AuctionRandomClose",
  AuctionRandomClose: "Closed",
  Closed: "PreOpen",
};

/** Extra chance (in percent) of a phase change, so the market does not stay long where orders are refused. */
const MOVE_ON: Record<PhaseName, number> = {
  PreOpen: 40,
  Continuous: 0,
  AuctionInput: 5,
  AuctionNoCancel: 10,
  AuctionRandomClose: 15, // it also closes by itself after a few events
  Closed: 40,
};

/** The generated numbers are always valid; a rejected one is a bug in this file. */
export function valid<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

export class CommandSource {
  private lastId = 0;
  /** Where the market should be by now. Only a guide: a crash can lose a phase change, then some changes are refused. */
  private phase: PhaseName = "Continuous";
  private halted = false; // the same

  /**
   * `whole`: every second order is amended by its whole quantity (D87), and the others as in older logs. `stops`: now and then the market is
   * halted for a while, or somebody cancels all orders (D88). Without them the commands are the same as ever.
   */
  constructor(
    private readonly rand: Rand,
    private readonly whole = false,
    private readonly stops = false,
  ) {}

  next(): EngineCommand {
    if (this.stops && this.rand.chance(this.halted ? 15 : 5)) return this.stop();
    const kind = this.rand.chance(MOVE_ON[this.phase]) ? "phase" : this.rand.weighted(KINDS);
    const px = () => valid(price(this.rand.int(95, 105)));
    const lots = (max: number) => valid(qty(this.rand.int(1, max)));
    switch (kind) {
      case "limit":
        return { type: "NewLimit", ...this.newOrder(), price: px(), qty: lots(10), ...this.stp() };
      case "postOnly":
        return { type: "NewLimit", ...this.newOrder(), price: px(), qty: lots(10), postOnly: true };
      case "duplicate":
        return { type: "NewLimit", orderId: this.earlierId(), ...this.trader(), price: px(), qty: lots(10) };
      case "market":
        return { type: "NewMarket", ...this.newOrder(), qty: lots(10), ...this.stp() };
      case "ioc":
        return { type: "NewIOC", ...this.newOrder(), price: px(), qty: lots(10), ...this.stp() };
      case "fok":
        return { type: "NewFOK", ...this.newOrder(), price: px(), qty: lots(20), ...this.stp() };
      case "cancel":
        return { type: "Cancel", orderId: this.earlierId() };
      case "amend": {
        const what = this.rand.pick(["price", "qty", "both"] as const);
        const id = this.earlierId();
        const change = { type: "Amend" as const, orderId: id, ...(what === "qty" ? {} : { newPrice: px() }) };
        if (what === "price") return change;
        const n = lots(10);
        if (!this.whole || id % 2 !== 0) return { ...change, newQty: n };
        return { ...change, newTotalQty: id % 4 === 0 ? n : valid(qty(Math.ceil(n / 4))) }; // small ones: some orders have filled that much already
      }
      case "config":
        return { type: "ConfigSet", config: this.config() };
      case "phase":
        return this.phaseChange();
      default:
        return assertNever(kind);
    }
  }

  private stop(): EngineCommand {
    const kind = this.rand.weighted(this.halted ? IN_A_HALT : NOT_IN_A_HALT);
    switch (kind) {
      case "Halt":
      case "Resume":
        this.halted = kind === "Halt";
        return { type: kind };
      case "CancelAll":
        return { type: kind, participant: this.participant() };
      case "OperatorCancel":
        return this.rand.chance(30) ? { type: kind, everybody: true } : { type: kind, participant: this.participant() };
      default:
        return assertNever(kind);
    }
  }

  private newOrder(): { orderId: OrderId; participant: ParticipantId; side: Side } {
    return { orderId: valid(orderId(++this.lastId)), ...this.trader() };
  }

  private trader(): { participant: ParticipantId; side: Side } {
    return { participant: this.participant(), side: this.rand.pick(["Buy", "Sell"] as const) };
  }

  private participant(): ParticipantId {
    return valid(participantId(this.rand.pick(PARTICIPANTS)));
  }

  /** One of the last 30 ids, or (seldom, and before the first order) one far beyond them. */
  private earlierId(): OrderId {
    const recent = this.lastId > 0 && !this.rand.chance(5);
    return valid(orderId(recent ? this.rand.int(Math.max(1, this.lastId - 29), this.lastId) : 1_000_000));
  }

  private stp(): { stp?: StpMode } {
    return this.rand.chance(50) ? {} : { stp: this.rand.pick(STP_MODES) };
  }

  /** Loose enough that most orders still pass; each limit is set about half the time. */
  private config(): RiskConfig {
    return {
      ...(this.rand.chance(50) ? { collarTicks: this.rand.int(3, 10) } : {}),
      ...(this.rand.chance(50) ? { maxOrderQty: this.rand.int(5, 20) } : {}),
      ...(this.rand.chance(50) ? { maxAbsPosition: this.rand.int(10, 60) } : {}),
      ...(this.rand.chance(30) ? { overrides: [{ participant: this.participant(), maxOrderQty: this.rand.int(1, 10) }] } : {}),
    };
  }

  private phaseChange(): PhaseChange {
    const to = this.rand.chance(15) ? this.rand.pick(PHASE_NAMES) : NEXT_PHASE[this.phase]; // a random one is often illegal: it must be refused
    if (transitionAllowed(this.phase, to)) this.phase = to;
    return this.changeTo(to);
  }

  private changeTo(to: PhaseName): PhaseChange {
    switch (to) {
      case "AuctionInput":
        return { type: "PhaseChange", to, referencePrice: valid(price(REFERENCE_PRICE)), bandPercent: this.rand.int(2, 10) };
      case "AuctionRandomClose":
        return { type: "PhaseChange", to, seed: this.rand.int(0, 1000), window: this.rand.int(1, 8) };
      case "PreOpen":
      case "Continuous":
      case "AuctionNoCancel":
      case "Closed":
        return { type: "PhaseChange", to };
      default:
        return assertNever(to);
    }
  }
}
