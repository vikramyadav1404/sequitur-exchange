// A market so small that everything that can happen in it is tried: two traders, two prices, orders for one or two lots, two position limits.
// spec/Matching.tla describes the same market in TLA+, and spec/Matching.states.json names the states that TLC finds there.
// The engine has to reach exactly these (D72). `npm run tla` checks the file from the other side.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { initialState, step, type EngineState } from "../../src/engine/engine.js";
import { orderId, participantId, price, qty, STP_MODES, type EngineCommand, type Fill, type SeqNo } from "../../src/domain/types.js";
import { must } from "../support/builders.js";
import { readText } from "../support/text.js";

const expected = JSON.parse(readText("spec/Matching.states.json")) as { orders: number; states: number; sha256: string };
const config = readText("spec/Matching.cfg");

const TRADERS = [1, 2];
const NUMBERS = [1, 2]; // prices, and quantities
const LIMITS = [1, 3];
const name = (trader: number) => must(participantId(`T${trader}`));

type Order = readonly [id: number, who: number, side: string, price: number, qty: number];
type Trade = readonly [maker: number, taker: number, buyer: number, seller: number, price: number, qty: number];
type Seen = { readonly state: EngineState; readonly book: readonly Order[]; readonly limit: number; readonly sent: number };

/** Every state that can be reached with this many accepted orders, as text. */
function everything(orders: number): string[] {
  const found = new Set<string>();
  let next: Seen[] = [];
  const add = (state: EngineState, limit: number, sent: number, trades: readonly Trade[]): void => {
    const { bids, asks } = state.book.snapshot();
    const of = (side: string, levels: typeof bids) => levels.flatMap((l) => l.orders.map((o): Order => [o.orderId, Number(o.participant.slice(1)), side, l.price, o.qty]));
    const book = [...of("Buy", bids), ...of("Sell", asks)];
    const key = JSON.stringify([book, TRADERS.map((t) => state.risk.positions.get(name(t)) ?? 0), limit, sent, trades]);
    if (!found.has(key)) next.push({ state, book, limit, sent });
    found.add(key);
  };
  const run = (state: EngineState, command: EngineCommand) => step(state, { seq: (state.lastSeq + 1) as SeqNo, ts: 0, command });
  const setLimit = (state: EngineState, limit: number) => run(state, { type: "ConfigSet", config: { maxAbsPosition: limit } }).state;

  for (const limit of LIMITS) add(setLimit(initialState(), limit), limit, 0, []);
  while (next.length > 0) {
    const now = next;
    next = [];
    for (const { state, book, limit, sent } of now) {
      const send = (command: Exclude<EngineCommand, { type: "ConfigSet" | "PhaseChange" }>, side: string, more: number): void => {
        const r = run(state, command);
        if (r.outputs[0]?.type === "Rejected") return; // no step in the model
        const owner = new Map(book.map(([id, who]) => [id, who]));
        if ("participant" in command) owner.set(command.orderId, Number(command.participant.slice(1)));
        const fills = r.outputs.filter((o): o is Fill => o.type === "Fill");
        add(r.state, limit, sent + more, fills.map((f): Trade => {
          const [maker, taker] = [owner.get(f.makerId) as number, owner.get(f.takerId) as number];
          return [f.makerId, f.takerId, side === "Buy" ? taker : maker, side === "Buy" ? maker : taker, f.price, f.qty];
        }));
      };
      if (sent < orders) {
        for (const who of TRADERS)
          for (const side of ["Buy", "Sell"] as const)
            for (const p of NUMBERS)
              for (const q of NUMBERS)
                for (const stp of STP_MODES)
                  for (const type of ["NewLimit", "NewIOC"] as const) send({ type, orderId: must(orderId(sent + 1)), participant: name(who), side, price: must(price(p)), qty: must(qty(q)), stp }, side, 1);
      }
      for (const [id, , side, p, q] of book) {
        send({ type: "Cancel", orderId: must(orderId(id)) }, side, 0);
        for (const newPrice of NUMBERS) for (const newQty of NUMBERS) if (newPrice !== p || newQty !== q) send({ type: "Amend", orderId: must(orderId(id)), newPrice: must(price(newPrice)), newQty: must(qty(newQty)) }, side, 0);
      }
      for (const other of LIMITS) if (other !== limit) add(setLimit(state, other), other, sent, []);
    }
  }
  return [...found].sort();
}

describe("a market where everything is tried", { timeout: 60_000 }, () => {
  it("has the bounds of the TLA+ model", () => {
    const set = (values: readonly (number | string)[]) => `{${values.map((v) => (typeof v === "string" ? `"${v}"` : v)).join(", ")}}`;
    for (const [constant, values] of [["Traders", TRADERS], ["Prices", NUMBERS], ["Lots", NUMBERS], ["Limits", LIMITS], ["Modes", STP_MODES]] as const) {
      expect(config).toContain(`  ${constant} = ${set(values)}\n`);
    }
  });

  it("the engine reaches exactly the states of the TLA+ model", () => {
    const states = everything(expected.orders);
    expect({ orders: expected.orders, states: states.length, sha256: createHash("sha256").update(states.join("\n")).digest("hex") }).toEqual(expected);
  });
});
