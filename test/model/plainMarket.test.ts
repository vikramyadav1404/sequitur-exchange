// The engine against a third market that was written from the rules only (D71). MODEL_LOGS=20000 runs more logs than usual.

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { amendMix, filledAgain } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { marketMix } from "../../src/sim/marketMix.js";
import { phaseName } from "../../src/auction/phase.js";
import { initialState, stepInPlace } from "../../src/engine/engine.js";
import { replayEvents } from "../../src/replay/replay.js";
import { valid } from "../../src/sim/commands.js";
import { Rand } from "../../src/sim/rand.js";
import { randomCommands } from "../../src/sim/logText.js";
import { LARGE_EVENTS } from "../../src/sim/largeEvents.js";
import { orderId, participantId, price, qty, type EngineCommand, type SeqNo } from "../../src/domain/types.js";
import { checkCommands, engineCommandsArb } from "../gen/commands.js";
import { firstDifference, mustAgree } from "./compare.js";
import { PlainMarket, type Json } from "./plainMarket.js";

const LOGS = Number(process.env["MODEL_LOGS"] ?? 400);
const EVENTS = 200;
/** Up to 12 small orders and one close, at prices next to each other. */
function smallAuction(seed: number, more = 0): EngineCommand[] {
  const rand = new Rand(seed);
  const near = () => valid(price(rand.int(98, 102)));
  const orders = Array.from({ length: rand.int(2, 12) }, (_, i): EngineCommand => {
    const order = { orderId: valid(orderId(i + 1)), participant: valid(participantId(`T${rand.int(1, 6)}`)), side: rand.pick(["Buy", "Sell"] as const), qty: valid(qty(more + rand.int(1, 3))) };
    return rand.chance(15) ? { type: "NewMarket", ...order } : { type: "NewLimit", ...order, price: near() };
  });
  return [{ type: "PhaseChange", to: "AuctionInput", referencePrice: near(), bandPercent: rand.pick([2, 100]) }, ...orders, { type: "PhaseChange", to: "Closed" }];
}

/** Two traders without limits of their own, who trade as much as there can be in one order, again and again. */
function pairs(lots: number): EngineCommand[] {
  const order = (i: number, who: string, side: "Buy" | "Sell", n: number): EngineCommand => ({ type: "NewLimit", orderId: valid(orderId(1_000 + i)), participant: valid(participantId(who)), side, price: valid(price(100)), qty: valid(qty(n)) });
  const both = (i: number, seller: string, buyer: string, n: number) => [order(i, seller, "Sell", n), order(i + 1, buyer, "Buy", n)];
  return [{ type: "PhaseChange", to: "Closed" }, { type: "PhaseChange", to: "PreOpen" }, { type: "PhaseChange", to: "Continuous" }, { type: "ConfigSet", config: {} }, ...both(0, "Y", "Z", lots), ...both(2, "Y", "Z", lots), ...both(4, "Y", "Z", 1), ...both(6, "Z", "Y", lots), ...both(8, "Z", "Y", lots), ...both(10, "Z", "Y", lots)];
}

/** Which rule of D43 finds the price, counted here a third time: volume and imbalance at every price from 1 to 200. */
function rulesNeeded(commands: readonly EngineCommand[]): "volume" | "imbalance" | "side" | "reference price" {
  const orders = commands.flatMap((c) => (c.type === "NewMarket" || c.type === "NewLimit" ? [{ side: c.side, qty: c.qty, price: c.type === "NewLimit" ? c.price : undefined }] : []));
  const prices = [...new Set(orders.flatMap((o) => (o.price === undefined ? [] : [o.price])))];
  const at = prices.map((p) => {
    const lots = (side: string, takes: (limit: number) => boolean) => orders.filter((o) => o.side === side && (o.price === undefined || takes(o.price))).reduce((n, o) => n + o.qty, 0);
    const [demand, supply] = [lots("Buy", (limit) => limit >= p), lots("Sell", (limit) => limit <= p)];
    return { volume: Math.min(demand, supply), surplus: demand - supply };
  });
  const most = at.filter((x) => x.volume === Math.max(...at.map((y) => y.volume)));
  const even = most.filter((x) => Math.abs(x.surplus) === Math.min(...most.map((y) => Math.abs(y.surplus))));
  if (most.length === 1) return "volume";
  if (even.length === 1) return "imbalance";
  return new Set(even.map((x) => Math.sign(x.surplus))).size === 1 && even[0]?.surplus !== 0 ? "side" : "reference price";
}

const seeds = Array.from({ length: LOGS }, (_, i) => i + 1);

describe("the plain market", { timeout: 3_600_000 }, () => {
  it("shares nothing with the program: it imports nothing, and nothing in src/ knows it", () => {
    const text = readFileSync("test/model/plainMarket.ts", "utf8");
    expect(text).not.toMatch(/^\s*import\b|\bimport\(|\brequire\(/m);
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(40);
    expect(files.filter((f) => readFileSync(`src/${f}`, "utf8").includes("plainMarket"))).toEqual([]);
  });

  it("gives the same outputs and states as the engine for the random logs of the simulator", () => {
    for (const seed of seeds) mustAgree(randomCommands(seed, EVENTS), `randomCommands(${seed}, ${EVENTS})`);
  });

  it("the same for markets that differ more: limits that are lowered, many traders, deep and wide books, whole days", () => {
    for (const seed of seeds) mustAgree(marketMix(seed, EVENTS), `marketMix(${seed}, ${EVENTS})`);
  });

  it("the same with amends that name the whole order, also with quantities close to 2^53 - 1 (D87)", () => {
    const seen = { amended: 0, ended: 0 };
    for (const seed of seeds) {
      mustAgree(randomCommands(seed, EVENTS, true), `randomCommands(${seed}, ${EVENTS}, true)`);
      mustAgree(marketMix(seed, EVENTS, 1, true), `marketMix(${seed}, ${EVENTS}, 1, true)`);
      const commands = amendMix(seed, EVENTS);
      mustAgree(commands, `amendMix(${seed}, ${EVENTS})`);
      for (const o of replayEvents(commands.map((command, i) => ({ seq: (i + 1) as SeqNo, ts: 0, command }))).outputs.flat()) {
        if (o.type === "Amended" && (o.filled ?? 0) > 0) seen.amended++;
        if (o.type === "Cancelled" && o.byAmend === true) seen.ended++;
      }
      const lots = Math.floor(Number.MAX_SAFE_INTEGER / 35 / (1 + (seed % 5)));
      mustAgree(amendMix(seed, EVENTS, lots), `amendMix(${seed}, ${EVENTS}, ${lots})`);
    }
    // The logs have to reach the new cases: an order that has filled something is changed, and one that has filled enough is ended.
    expect(seen.amended / LOGS).toBeGreaterThan(2);
    expect(seen.ended / LOGS).toBeGreaterThan(0.5);
  });

  it("the same for markets that are halted, and in which somebody cancels all orders, in every phase (D88)", () => {
    const seen = new Map<string, number>();
    const see = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
    for (const seed of seeds) {
      mustAgree(randomCommands(seed, EVENTS, true, true), `randomCommands(${seed}, ${EVENTS}, true, true)`);
      const commands = haltMix(seed, EVENTS);
      mustAgree(commands, `haltMix(${seed}, ${EVENTS})`);
      mustAgree(haltMix(seed, EVENTS, true), `haltMix(${seed}, ${EVENTS}, true)`); // with disabled traders (D92)
      let state = initialState();
      commands.forEach((command, i) => {
        const { phase, haltedAt } = state;
        const isDue = phase.kind === "ClosingAuction" && phase.stage.kind === "RandomClose" && i + 1 >= phase.stage.closeAt;
        const r = stepInPlace(state, { seq: (i + 1) as SeqNo, ts: 0, command });
        state = r.state;
        if (command.type === "Halt" && haltedAt === 0) see(isDue ? "halted when a close was due" : `halted in ${phaseName(phase)}`);
        if (haltedAt > 0 && isDue) see("a close waits");
        for (const o of r.outputs) {
          if (o.type === "PhaseChangeRejected" && o.halted === true) see("a close that would trade is refused");
          if (o.type === "Uncrossed" && haltedAt > 0) see("a close that does not trade");
          if (o.type === "CancelAllRejected") see("a participant may not cancel");
          if (o.type === "AllCancelled" && o.orders > 1) see(`${command.type}${"everybody" in command ? " of everybody" : ""}, ${phase.kind}`);
        }
      });
    }
    // The logs have to reach all of it.
    const rare = [
      "halted when a close was due", "a close waits", "a close that would trade is refused", "a close that does not trade", "a participant may not cancel",
      ...["PreOpen", "Continuous", "AuctionInput", "AuctionNoCancel", "AuctionRandomClose", "Closed"].map((p) => `halted in ${p}`),
      ...["CancelAll", "OperatorCancel", "OperatorCancel of everybody"].flatMap((c) => ["Continuous", "ClosingAuction", "Closed"].map((p) => `${c}, ${p}`)),
    ];
    expect(rare.filter((what) => (seen.get(what) ?? 0) < LOGS / 40)).toEqual([]);
  });

  it("the same for thousands of small closing auctions, where many prices trade the same volume", () => {
    let ties = 0; // auctions in which rule 4 of D43 decides: the same volume and the same imbalance on both sides
    for (let seed = 1; seed <= LOGS * 20; seed++) {
      const commands = smallAuction(seed);
      mustAgree(commands, `smallAuction(${seed})`);
      if (rulesNeeded(commands) === "reference price") ties++;
    }
    expect(ties).toBeGreaterThan(LOGS / 10);
  });

  it("the same trades in auctions whose totals are above 2^53, where only the volume in the answer is rounded (B28)", () => {
    for (let seed = 1; seed <= LOGS * 5; seed++) {
      const commands = smallAuction(seed, Number.MAX_SAFE_INTEGER - 3);
      const model = new PlainMarket();
      const wanted = commands.flatMap((c) => model.step(c as unknown as Json));
      let state = initialState();
      const given = commands.flatMap((command, i) => {
        const r = stepInPlace(state, { seq: (i + 1) as SeqNo, ts: 0, command });
        state = r.state;
        return r.outputs;
      });
      const rounded = JSON.parse(JSON.stringify(wanted, (_key, v: unknown) => (typeof v === "bigint" ? Number(v) : v))) as unknown;
      expect(given, `smallAuction(${seed}, 2^53 - 4)`).toEqual(rounded);
    }
  });

  it("the same with very large quantities, as long as their total is below 2^53", () => {
    const lots = Math.floor(Number.MAX_SAFE_INTEGER / (EVENTS * 300 * 5));
    for (const seed of seeds.slice(0, LOGS / 4)) mustAgree(marketMix(seed, EVENTS, lots), `marketMix(${seed}, ${EVENTS}, ${lots})`);
  });

  it("the same with quantities close to 2^53 - 1, where traders without a limit reach the largest position there is (D74)", () => {
    const lots = Math.floor(Number.MAX_SAFE_INTEGER / (300 * 5));
    let refused = 0;
    for (const seed of seeds) {
      const commands = marketMix(seed, EVENTS, lots).map((c) => (c.type === "ConfigSet" && seed % 2 === 0 ? { type: c.type, config: { maxOrderQty: Number.MAX_SAFE_INTEGER } } : c));
      mustAgree(commands, `marketMix(${seed}, ${EVENTS}, ${lots})${seed % 2 === 0 ? " without position limits" : ""}`);
      const nearly = [...commands.slice(0, 40), ...pairs(Number.MAX_SAFE_INTEGER - (seed % 3))];
      mustAgree(nearly, `marketMix(${seed}, 40, ${lots}) and pairs(2^53 - ${1 + (seed % 3)})`);
      const { state, outputs } = replayEvents(nearly.map((command, i) => ({ seq: (i + 1) as SeqNo, ts: 0, command })));
      expect([...state.risk.positions.values()].every(Number.isSafeInteger)).toBe(true);
      if (JSON.stringify(outputs).includes("risk: position limit")) refused++;
    }
    expect(refused).toBeGreaterThan(LOGS / 2);
  });

  it("the same for the commands of the property tests, which are made as short as possible if they differ (property)", () => {
    checkCommands<EngineCommand>(engineCommandsArb(80, true), (commands) => {
      const d = firstDifference(commands, 1);
      if (d !== undefined) throw new Error(`event ${d.event}, ${d.what}: engine ${d.engine}, model ${d.model}`);
    });
  });

  it("the same for one event with many outputs", () => {
    for (const [name, make] of Object.entries(LARGE_EVENTS)) mustAgree(make(60), name);
  });

  it("the same for an order that has filled more than there are numbers for (D87)", () => {
    mustAgree(filledAgain(), "filledAgain");
  });
});
