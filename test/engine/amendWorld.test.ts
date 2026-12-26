// One order that its trader changes while others trade with it. spec/Amend.tla describes what can happen to it, and
// spec/Amend.states.json names the states and steps that TLC finds there. Here the engine does everything that can happen, and it has to
// come to exactly these (D87). `npm run tla` checks the file from the other side.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { initialState, step, type EngineState } from "../../src/engine/engine.js";
import { orderId, participantId, price, qty, type EngineCommand, type Output, type SeqNo } from "../../src/domain/types.js";
import { must } from "../support/builders.js";
import { readText } from "../support/text.js";

const expected = JSON.parse(readText("spec/Amend.states.json")) as { states: number; steps: number; sha256: string };
const config = readText("spec/Amend.cfg");

const TOTALS = [1, 2, 3, 4, 5];
const MAX_ORDER_QTY = 4;
const MAX_REQUESTS = 3;
const ORDER = must(orderId(1));
const TRADER = must(participantId("trader"));
const OTHERS = must(participantId("others"));

type World = {
  readonly state: EngineState;
  readonly filled: number;
  readonly whole: number;
  readonly most: number;
  readonly wire: readonly (readonly [number: number, total: number])[];
  readonly sent: number;
};

const run = (state: EngineState, command: EngineCommand) => step(state, { seq: (state.lastSeq + 1) as SeqNo, ts: 0, command });
const leftOf = (state: EngineState): number => state.book.snapshot().bids.flatMap((l) => l.orders).find((o) => o.orderId === ORDER)?.qty ?? 0;

/** Somebody sells to the order; or its trader does, by mistake. */
function sell(w: World, lots: number, own: boolean): World {
  const r = run(w.state, { type: "NewIOC", orderId: must(orderId(w.state.book.largestId() + 1)), participant: own ? TRADER : OTHERS, side: "Sell", price: must(price(1)), qty: must(qty(lots)), stp: "DecrementAndCancel" });
  const filled = r.outputs.reduce((sum, o) => sum + (o.type === "Fill" && o.makerId === ORDER ? o.qty : 0), 0);
  return { ...w, state: r.state, filled: w.filled + filled, whole: w.whole - (lots - filled) };
}

/** `to`: also a new price, so the order leaves its place in the book and arrives again. */
function request(w: World, total: number, to: number | undefined): { world: World; outputs: readonly Output[] } {
  const move = to === undefined ? {} : { newPrice: must(price(to)) };
  const r = run(w.state, total === 0 ? { type: "Cancel", orderId: ORDER } : { type: "Amend", orderId: ORDER, ...move, newTotalQty: must(qty(total)) });
  const amended = r.outputs.find((o) => o.type === "Amended");
  return { world: { ...w, state: r.state, whole: amended === undefined ? w.whole : amended.qty + (amended.filled ?? NaN) }, outputs: r.outputs };
}

function everything(): { states: ReadonlySet<string>; steps: ReadonlySet<string>; outputs: ReadonlySet<string> } {
  const states = new Set<string>();
  const steps = new Set<string>();
  const outputs = new Set<string>();
  let next: World[] = [];
  const keyOf = (w: World) => JSON.stringify([leftOf(w.state), w.filled, w.whole, w.most, w.wire, w.sent]);
  const add = (from: string | undefined, w: World): void => {
    const key = keyOf(w);
    if (leftOf(w.state) > 0) expect(w.state.book.filledOf(ORDER)).toBe(w.filled);
    if (!states.has(key)) next.push(w);
    states.add(key);
    if (states.size > 2 * expected.states) throw new Error(`far more can happen than in the model, for example ${key}`); // a wrong engine could go on for ever
    if (from !== undefined && from !== key) steps.add(`${from} ${key}`);
  };
  const empty = run(initialState(), { type: "ConfigSet", config: { maxOrderQty: must(qty(MAX_ORDER_QTY)) } }).state;
  for (const whole of TOTALS) {
    const r = run(empty, { type: "NewLimit", orderId: ORDER, participant: TRADER, side: "Buy", price: must(price(10)), qty: must(qty(whole)) });
    if (r.outputs[0]?.type === "Accepted") add(undefined, { state: r.state, filled: 0, whole, most: whole, wire: [], sent: 0 });
  }
  while (next.length > 0) {
    const now = next;
    next = [];
    for (const w of now) {
      const from = keyOf(w);
      for (let lots = 1; lots <= leftOf(w.state); lots++) for (const own of [false, true]) add(from, sell(w, lots, own));
      if (w.sent < MAX_REQUESTS) for (const total of [0, ...TOTALS]) add(from, { ...w, most: Math.max(w.most, total), wire: [...w.wire, [w.sent + 1, total]], sent: w.sent + 1 });
      for (const [number, total] of w.wire) {
        for (const to of [undefined, 10, 11]) {
          const { world, outputs: said } = request(w, total, to);
          for (const o of said) outputs.add(o.type === "Rejected" ? o.reason : o.type === "Cancelled" ? `Cancelled ${o.byAmend === true ? "by an amend" : "by a cancel"}` : o.type);
          add(from, world); // a copy of it can come again
          add(from, { ...world, wire: w.wire.filter(([n]) => n !== number) });
        }
      }
    }
  }
  return { states, steps, outputs };
}

// Only calculation, so the time says something about the computer and nothing about the program. A busy Windows laptop can need many times as long as Linux.
describe("an order that is changed while others trade with it", { timeout: 600_000 }, () => {
  it("has the bounds of the TLA+ model", () => {
    for (const [constant, value] of [["Totals", `{${TOTALS.join(", ")}}`], ["MaxOrderQty", MAX_ORDER_QTY], ["MaxRequests", MAX_REQUESTS]] as const) expect(config).toContain(`  ${constant} = ${value}\n`);
  });

  it("the engine has exactly the states and steps of the TLA+ model, and every answer to a request comes", () => {
    const { states, steps, outputs } = everything();
    const sha256 = createHash("sha256").update([...steps].sort().join("\n")).digest("hex");
    expect(outputs).toEqual(new Set(["Amended", "Cancelled by an amend", "Cancelled by a cancel", "unknown orderId", "risk: order qty above limit"]));
    expect({ states: states.size, steps: steps.size, sha256 }).toEqual(expected);
  });
});
