// The two traders of the house (D58): they keep a market alive, and never do anything the engine has to refuse.

import { describe, expect, it } from "vitest";
import { House, LEVELS } from "../../src/server/house.js";
import { HOUSE, type Market } from "../../src/server/market.js";
import type { LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import type { Output, SequencedEvent } from "../../src/domain/types.js";
import { buy, join, openMarket, sell } from "../support/server.js";

const makers = (m: Market, side: "bids" | "asks") => m.book()[side].filter((l) => l.orders.some((o) => o.participant === HOUSE.maker)).map((l) => l.price);
const around = (middle: number) => ({
  bids: Array.from({ length: LEVELS }, (_, i) => middle - 1 - i),
  asks: Array.from({ length: LEVELS }, (_, i) => middle + 1 + i),
});
/** The whole log with the engine's answers. */
function events(m: Market): { command: SequencedEvent["command"]; outputs: readonly Output[] }[] {
  const all: { command: SequencedEvent["command"]; outputs: readonly Output[] }[] = [];
  const copy = new Replica();
  while (copy.position().after < m.last()) {
    if (!copy.absorb(m.read(copy.position()) as LogReply, ({ command }, outputs) => all.push({ command, outputs })).ok) throw new Error("bad log");
  }
  return all;
}
const outputs = (m: Market) => events(m).flatMap((e) => e.outputs);
/** Two others trade one lot at this price. */
function tradeAt(m: Market, price: number): void {
  m.submit(join(m, `Seller ${price}`).who, sell(price, 1));
  m.submit(join(m, `Buyer ${price}`).who, buy(price, 1));
  expect(m.lastPrice()).toBe(price);
}

describe("the house", () => {
  it("fills an empty book in its first step, around 100", () => {
    const m = openMarket();
    const house = new House(m, 1);
    house.step();
    expect(house.price()).toBe(100);
    expect({ bids: makers(m, "bids"), asks: makers(m, "asks") }).toEqual(around(100));
    expect(m.last()).toBe(1 + 2 * LEVELS);
  });

  it("keeps a two-sided market for a long time, with trades, a moving price, and no order that is refused", () => {
    const m = openMarket();
    const house = new House(m, 3);
    const moves = new Map<number, number>();
    let before = house.price();
    for (let i = 0; i < 3000; i++) {
      house.step();
      const bids = makers(m, "bids");
      const asks = makers(m, "asks");
      expect(bids.length).toBeGreaterThan(0);
      expect(asks.length).toBeGreaterThan(0);
      expect(around(house.price()).bids).toEqual(expect.arrayContaining(bids)); // the taker may have emptied a level
      expect(around(house.price()).asks).toEqual(expect.arrayContaining(asks));
      moves.set(house.price() - before, (moves.get(house.price() - before) ?? 0) + 1);
      before = house.price();
    }
    expect([...moves.keys()].sort((a, b) => a - b)).toEqual([-1, 0, 1]);
    for (const step of [-1, 1]) expect(moves.get(step)).toBeGreaterThan(200); // up as well as down
    const all = events(m);
    expect(all.flatMap((e) => e.outputs).filter((o) => o.type === "Rejected")).toEqual([]);
    // The maker only takes back what it does not want any more: one order on each side when the price moves a tick.
    const cancels = all.filter((e) => e.command.type === "Cancel").length;
    expect(cancels).toBeGreaterThan(0);
    expect(cancels).toBeLessThanOrEqual(2 * ((moves.get(-1) ?? 0) + (moves.get(1) ?? 0)));
    const taken = all.flatMap((e) => (e.command.type === "NewMarket" ? [e.command.side] : []));
    for (const side of ["Buy", "Sell"]) expect(taken.filter((s) => s === side).length).toBeGreaterThan(300);
    expect(taken.length).toBeLessThan(1500); // now and then, not in every step
  });

  it("does the same with the same seed, and something else with another one", () => {
    const run = (seed: number) => {
      const m = openMarket();
      const house = new House(m, seed);
      for (let i = 0; i < 50; i++) house.step();
      return JSON.stringify([m.book(), m.last()]);
    };
    expect(run(1)).toBe(run(1));
    expect(run(1)).not.toBe(run(2));
  });

  it("stays where it is if the others trade nearby, and goes to them if they trade far away", () => {
    for (let seed = 1; seed <= 10; seed++) {
      for (const [price, goes] of [[100 - LEVELS, false], [100 + LEVELS, false], [100 - LEVELS - 1, true], [100 + LEVELS + 1, true], [60, true]] as const) {
        const m = openMarket();
        tradeAt(m, price);
        const house = new House(m, seed);
        house.step();
        if (goes) expect(house.price()).toBe(price);
        else expect(Math.abs(house.price() - 100)).toBeLessThanOrEqual(1);
      }
    }
  });

  it("trades with whoever is in its way", () => {
    const m = openMarket();
    m.submit(join(m, "Asha").who, sell(97, 20)); // the maker wants to buy at 99, 98 and 97
    new House(m, 1).step();
    expect(m.lastPrice()).toBe(97);
    expect(outputs(m).filter((o) => o.type === "Rejected")).toEqual([]);
  });

  it("puts its own orders next to the ones of the others, and does not touch theirs", () => {
    const m = openMarket();
    const asha = join(m, "Asha").who;
    const theirs = [buy(98, 4), buy(90, 1), sell(103, 4)];
    for (const order of theirs) m.submit(asha, order);
    new House(m, 1).step();
    expect({ bids: makers(m, "bids"), asks: makers(m, "asks") }).toEqual(around(100));
    const { bids, asks } = m.book();
    expect([...bids, ...asks].flatMap((l) => l.orders).filter((o) => o.participant === asha)).toHaveLength(3);
    expect(m.last()).toBe(1 + theirs.length + 2 * LEVELS); // it did not even try to cancel them
  });

  it("is quiet in every phase but continuous trading", () => {
    const m = openMarket();
    const house = new House(m, 1);
    const { who } = join(m, "Operator");
    m.submit(who, { type: "PhaseChange", to: "Closed" }, true);
    const before = m.last();
    for (let i = 0; i < 20; i++) house.step();
    expect(m.last()).toBe(before);
    m.submit(who, { type: "PhaseChange", to: "PreOpen" }, true);
    m.submit(who, { type: "PhaseChange", to: "Continuous" }, true);
    house.step();
    expect(m.last()).toBeGreaterThan(before + 2);
  });

  it("a house that starts in an old market goes on at its last price, but never below 1", () => {
    const m = openMarket();
    tradeAt(m, 3);
    new House(m, 1).step();
    expect({ bids: makers(m, "bids"), asks: makers(m, "asks") }).toEqual({ bids: [5, 4, 3, 2, 1], asks: [7, 8, 9, 10, 11] });
  });
});
