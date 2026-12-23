// TRADING PHASES (D42). Pure.
//
//   PreOpen --> Continuous --> ClosingAuction: Input --> NoCancel --> RandomClose --> Closed --> PreOpen
//                   +--------------> Closed            +--> Closed     +--> Closed
//
// What each phase accepts (anything else is Rejected "wrong phase"):
//   PreOpen, Closed   Cancel only (no new orders, no amends)
//   Continuous        every order command (the normal book)
//   Auction Input     at-auction (market) orders, at-auction limit orders inside the stage-1 band
//                     (reference +/- bandPercent %), cancels, amends of limit orders inside the band
//   NoCancel and      at-auction orders and limit orders inside [min, max] of the lowest ask and the
//   RandomClose       highest bid recorded at the end of Input (the band if a side was empty);
//                     no cancels, no amends
// IOC, FOK and post-only orders are never accepted in the auction. Nothing matches until the uncross.

import type { OrderId, ParticipantId, PhaseName, Price, Side } from "../domain/types.js";

/** An at-auction (market) order waiting for the uncross. It has no price, so it is not in the book. */
export type AtAuctionOrder = { readonly orderId: OrderId; readonly participant: ParticipantId; readonly side: Side; readonly qty: number };

export type AuctionStage =
  | { readonly kind: "Input" }
  | { readonly kind: "NoCancel"; readonly lo: Price; readonly hi: Price }
  | { readonly kind: "RandomClose"; readonly lo: Price; readonly hi: Price; readonly closeAt: number };

export type TradingPhase =
  | { readonly kind: "PreOpen" }
  | { readonly kind: "Continuous" }
  | {
      readonly kind: "ClosingAuction";
      readonly stage: AuctionStage;
      readonly referencePrice: Price;
      readonly band: readonly [Price, Price]; // stage-1 price limit, inclusive
      readonly atAuction: readonly AtAuctionOrder[]; // arrival order
    }
  | { readonly kind: "Closed" };

/** Old logs have no PhaseChange, so the market starts in Continuous and they replay as before. */
export const initialPhase = (): TradingPhase => ({ kind: "Continuous" });

export function phaseName(p: TradingPhase): PhaseName {
  if (p.kind !== "ClosingAuction") return p.kind;
  return p.stage.kind === "Input" ? "AuctionInput" : p.stage.kind === "NoCancel" ? "AuctionNoCancel" : "AuctionRandomClose";
}

const ALLOWED: Record<PhaseName, readonly PhaseName[]> = {
  PreOpen: ["Continuous"],
  Continuous: ["AuctionInput", "Closed"],
  AuctionInput: ["AuctionNoCancel", "Closed"],
  AuctionNoCancel: ["AuctionRandomClose", "Closed"],
  AuctionRandomClose: ["Closed"],
  Closed: ["PreOpen"],
};
export const transitionAllowed = (from: PhaseName, to: PhaseName): boolean => ALLOWED[from].includes(to);

/** Stage-1 band: reference +/- pct %, rounded inwards to whole ticks, never below 1 or above the largest price. */
export function bandFor(referencePrice: number, pct: number): readonly [Price, Price] {
  // pct % of the reference, rounded down. In two parts, because referencePrice * pct can be above 2^53 - 1 (BUG_DIARY B9).
  const distance = Math.floor(referencePrice / 100) * pct + Math.floor(((referencePrice % 100) * pct) / 100);
  return [Math.max(1, referencePrice - distance) as Price, Math.min(Number.MAX_SAFE_INTEGER, referencePrice + distance) as Price];
}

/** mulberry32's first output for `seed`, as an unsigned 32-bit integer. Seeded, so replay gives the same value. */
export function firstRandom(seed: number): number {
  let t = (seed + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}

/** The auction closes when an event with seq >= closeAt arrives: 1..window events after the RandomClose change. */
export const closeAtFor = (changeSeq: number, seed: number, window: number): number => changeSeq + 1 + (firstRandom(seed) % window);

/** Canonical, order-independent form for the state hash (D44). */
export function canonicalPhase(p: TradingPhase): unknown {
  if (p.kind !== "ClosingAuction") return [p.kind];
  const s = p.stage;
  return [
    "ClosingAuction",
    s.kind,
    p.referencePrice,
    [p.band[0], p.band[1]],
    s.kind === "Input" ? null : [s.lo, s.hi],
    s.kind === "RandomClose" ? s.closeAt : null,
    p.atAuction.map((o) => [o.orderId, o.participant, o.side, o.qty]),
  ];
}

/** Inverse of canonicalPhase (for snapshots). Throws on a shape it does not know. */
export function phaseFromCanonical(c: unknown): TradingPhase {
  const a = c as unknown[];
  if (a[0] === "PreOpen" || a[0] === "Continuous" || a[0] === "Closed") return { kind: a[0] };
  if (a[0] !== "ClosingAuction") throw new Error(`unknown phase ${JSON.stringify(a[0])}`);
  const [, stage, ref, band, range, closeAt, orders] = a as [string, string, number, [number, number], [number, number] | null, number | null, [number, string, Side, number][]];
  const s: AuctionStage =
    stage === "Input"
      ? { kind: "Input" }
      : stage === "NoCancel"
        ? { kind: "NoCancel", lo: (range as [number, number])[0] as Price, hi: (range as [number, number])[1] as Price }
        : { kind: "RandomClose", lo: (range as [number, number])[0] as Price, hi: (range as [number, number])[1] as Price, closeAt: closeAt as number };
  return {
    kind: "ClosingAuction",
    stage: s,
    referencePrice: ref as Price,
    band: [band[0] as Price, band[1] as Price],
    atAuction: orders.map(([orderId, participant, side, qty]) => ({ orderId: orderId as OrderId, participant: participant as ParticipantId, side, qty })),
  };
}
