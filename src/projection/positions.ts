// POSITIONS + PnL PROJECTION (D35). Pure: a fold over (events, outputs), so it can be rebuilt from
// the log alone (replay the log, then fold). No floats anywhere: prices times lots can be above 2^53, so they are bigints (B29).
//
// Accounting: FIFO lots. Every fill opens lots or closes the oldest open lots of the other direction.
// - position:        signed lots (+ long, - short)
// - average entry:   exact rational { num, den } = (sum of price x lots of the open lots) / |position|
//                    (null when flat)
// - realised PnL:    integer ticks x lots; closing q lots opened at p0 with a trade at p1 earns
//                    (p1 - p0) x q for a long lot and (p0 - p1) x q for a short lot.
// FIFO keeps realised PnL an integer; average-cost accounting would make it a fraction.

import { Owners } from "../book/owners.js";
import { commandSide } from "../domain/aggressor.js";
import { isNewOrder, type Output, type ParticipantId, type SequencedEvent, type Side } from "../domain/types.js";

type Lot = { readonly price: number; qty: number }; // qty > 0; the direction is the position's sign

type Account = { position: number; lots: Lot[]; realised: bigint };

export type PositionReport = {
  readonly participant: ParticipantId;
  readonly position: number;
  readonly avgEntry: { readonly num: bigint; readonly den: bigint } | null; // num / den ticks, reduced
  readonly realisedPnl: bigint; // ticks x lots
};

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b)); // of numbers that are not negative

export class PositionProjection {
  private readonly owners = new Owners(); // every accepted order id -> participant
  private readonly accounts = new Map<ParticipantId, Account>();

  /** Fold in one event and the outputs the engine gave for it. */
  apply(event: SequencedEvent, outputs: readonly Output[]): void {
    const cmd = event.command;
    if (isNewOrder(cmd) && outputs[0]?.type === "Accepted") this.owners.add(cmd.orderId, cmd.participant);
    const cmdSide = commandSide(cmd, outputs);
    for (const o of outputs) {
      if (o.type !== "Fill") continue;
      const taker = this.owners.get(o.takerId);
      const maker = this.owners.get(o.makerId);
      // An auction fill has no aggressor; by convention takerId is the buy order (D43).
      const takerSide: Side | undefined = o.auction === true ? "Buy" : cmdSide;
      if (taker === undefined || maker === undefined || takerSide === undefined) throw new Error(`fill ${o.makerId}/${o.takerId} with unknown owner or side`);
      const q = takerSide === "Buy" ? o.qty : -o.qty;
      this.trade(taker, q, o.price);
      this.trade(maker, -q, o.price);
    }
  }

  /** `signed` lots at `price`: + bought, - sold. */
  private trade(who: ParticipantId, signed: number, price: number): void {
    let a = this.accounts.get(who);
    if (a === undefined) {
      a = { position: 0, lots: [], realised: 0n };
      this.accounts.set(who, a);
    }
    let left = Math.abs(signed);
    const dir = Math.sign(signed);
    // Close the oldest lots of the other direction first.
    while (left > 0 && a.position !== 0 && Math.sign(a.position) !== dir) {
      const lot = a.lots[0] as Lot;
      const q = Math.min(left, lot.qty);
      a.realised += BigInt(a.position > 0 ? price - lot.price : lot.price - price) * BigInt(q);
      lot.qty -= q;
      if (lot.qty === 0) a.lots.shift();
      a.position += dir * q;
      left -= q;
    }
    if (left > 0) {
      a.lots.push({ price, qty: left });
      a.position += dir * left;
    }
  }

  /** One row per participant that ever traded, sorted by participant. */
  report(): PositionReport[] {
    return [...this.accounts.entries()]
      .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
      .map(([participant, a]) => {
        const cost = a.lots.reduce((n, l) => n + BigInt(l.price) * BigInt(l.qty), 0n);
        const den = BigInt(Math.abs(a.position));
        const g = den === 0n ? 1n : gcd(cost, den);
        return { participant, position: a.position, avgEntry: den === 0n ? null : { num: cost / g, den: den / g }, realisedPnl: a.realised };
      });
  }
}

/** Build the projection from a whole log's events and the outputs a replay produced for them. */
export function projectPositions(events: readonly SequencedEvent[], outputs: readonly (readonly Output[])[]): PositionReport[] {
  const p = new PositionProjection();
  events.forEach((e, i) => p.apply(e, outputs[i] ?? []));
  return p.report();
}

/** "+3 @ 301/3 (100.33)" - readable, but the exact value is the fraction. */
export function showPosition(r: PositionReport): string {
  const avg = r.avgEntry === null ? "flat" : r.avgEntry.den === 1n ? `@ ${r.avgEntry.num}` : `@ ${r.avgEntry.num}/${r.avgEntry.den}`;
  return `${r.participant}: ${r.position > 0 ? "+" : ""}${r.position} ${avg}, realised ${r.realisedPnl}`;
}
