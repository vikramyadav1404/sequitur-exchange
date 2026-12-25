// ORDERS THAT ARE CHANGED WHILE OTHERS TRADE WITH THEM (D87). In the other random markets an amend mostly comes too late, because its order is
// finished. Here some large orders rest, many small ones trade with them, and the amends are about the large ones: by the whole quantity, by
// what should be left as in older logs, or only by a price, which can cross the other side.

import type { EngineCommand, OrderId, ParticipantId, Side, StpMode } from "../domain/types.js";
import { orderId, participantId, price, qty, STP_MODES } from "../domain/types.js";
import { valid } from "./commands.js";
import { Rand } from "./rand.js";

const KINDS = [
  [18, "large"],
  [34, "small"],
  [38, "amend"],
  [4, "cancel"],
  [2, "config"],
  [2, "day"],
] as const;
/** So many large orders are remembered, the newest ones. */
const REMEMBERED = 8;
const MOST = 30;
/** No command brings more lots than this. */
export const MOST_AMENDED = MOST + 5;

/** `count` commands; the same seed always gives the same ones. `lots` multiplies every quantity and every limit on lots. */
export function amendMix(seed: number, count: number, lots = 1): EngineCommand[] {
  const rand = new Rand(seed);
  const large: OrderId[] = [];
  let last = 0;
  const id = () => valid(orderId(++last));
  const trader = (): ParticipantId => valid(participantId(`T${rand.int(1, 5)}`));
  const n = (from: number, to: number) => valid(qty(rand.int(from, to) * lots));
  const near = (side: Side) => valid(price(side === "Buy" ? rand.int(97, 100) : rand.int(101, 104)));
  const stp = (): { stp?: StpMode } => (rand.chance(60) ? {} : { stp: rand.pick(STP_MODES) });

  const commands = (): EngineCommand[] => {
    const side = rand.pick<Side>(["Buy", "Sell"]);
    switch (rand.weighted(KINDS)) {
      case "large": {
        const order = id();
        large.push(order);
        if (large.length > REMEMBERED) large.shift();
        return [{ type: "NewLimit", orderId: order, participant: trader(), side, price: near(side), qty: n(8, MOST), ...(rand.chance(10) ? { postOnly: true as const } : {}), ...stp() }];
      }
      case "small":
        return [rand.chance(50) ? { type: "NewMarket", orderId: id(), participant: trader(), side, qty: n(1, 5), ...stp() } : { type: "NewIOC", orderId: id(), participant: trader(), side, price: valid(price(rand.int(98, 103))), qty: n(1, 9), ...stp() }];
      case "amend": {
        const order = large.length === 0 ? id() : rand.pick(large);
        const change = { type: "Amend" as const, orderId: order, ...(rand.chance(30) ? { newPrice: valid(price(rand.int(97, 104))) } : {}) };
        const how = rand.int(1, 10);
        if (how <= 6) return [{ ...change, newTotalQty: n(1, MOST_AMENDED) }];
        if (how <= 9) return [{ ...change, newQty: n(1, MOST) }];
        return [{ ...change, newPrice: valid(price(rand.int(97, 104))) }];
      }
      case "cancel":
        return large.length === 0 ? [] : [{ type: "Cancel", orderId: rand.pick(large) }];
      case "config":
        return [{ type: "ConfigSet", config: { ...(rand.chance(50) ? { maxOrderQty: rand.int(MOST / 2, MOST_AMENDED) * lots } : {}), ...(rand.chance(50) ? { maxAbsPosition: Math.min(Number.MAX_SAFE_INTEGER, rand.int(20, 150) * lots) } : {}), ...(rand.chance(30) ? { collarTicks: rand.int(1, 6) } : {}) } }];
      case "day":
        // A closing auction with amends in it, and then the next day.
        return [
          { type: "PhaseChange", to: "AuctionInput", referencePrice: valid(price(rand.int(99, 102))), bandPercent: rand.int(2, 10) },
          ...Array.from({ length: rand.int(2, 6) }, (): EngineCommand => ({ type: "Amend", orderId: large.length === 0 ? id() : rand.pick(large), newTotalQty: n(1, MOST_AMENDED), ...(rand.chance(50) ? { newPrice: valid(price(rand.int(95, 106))) } : {}) })),
          { type: "PhaseChange", to: "Closed" },
          { type: "PhaseChange", to: "PreOpen" },
          { type: "PhaseChange", to: "Continuous" },
        ];
    }
  };
  const all: EngineCommand[] = [];
  while (all.length < count) for (const c of commands()) all.push(c);
  return all.slice(0, count);
}

/**
 * An order that has filled more lots than there are numbers for. Amends as in older logs can do that, because they say what should be left
 * (D29): so the count stops at the largest number (D87). Order 1 fills nearly that much, `alice` gives the lots back to `bob`, so that both
 * can trade as much again, and order 1 gets large again. The amend of order 5 is there so that the count is in the state hash.
 */
export function filledAgain(): EngineCommand[] {
  const MAX = Number.MAX_SAFE_INTEGER;
  const [alice, bob] = [valid(participantId("alice")), valid(participantId("bob"))];
  const order = (type: "NewLimit" | "NewIOC", id: number, participant: ParticipantId, side: Side, px: number, lots: number): EngineCommand => ({ type, orderId: valid(orderId(id)), participant, side, price: valid(price(px)), qty: valid(qty(lots)) });
  const [first, fifth] = [valid(orderId(1)), valid(orderId(5))];
  return [
    order("NewLimit", 1, alice, "Buy", 80, MAX),
    order("NewIOC", 2, bob, "Sell", 80, MAX - 1),
    order("NewLimit", 3, bob, "Buy", 90, MAX - 1),
    order("NewIOC", 4, alice, "Sell", 90, MAX - 1),
    order("NewLimit", 5, bob, "Sell", 95, 3),
    { type: "Amend", orderId: fifth, newTotalQty: valid(qty(2)) },
    { type: "Amend", orderId: first, newQty: valid(qty(MAX)) },
    order("NewIOC", 6, bob, "Sell", 80, 10),
    order("NewIOC", 7, bob, "Sell", 80, 7),
    { type: "Amend", orderId: first, newTotalQty: valid(qty(MAX)) },
  ];
}
