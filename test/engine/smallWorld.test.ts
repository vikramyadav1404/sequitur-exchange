// A market so small that everything that can happen in it is tried: two traders, two prices, orders for one or three lots, two position limits.
// spec/Matching.tla describes the same market in TLA+, and spec/Matching.states.json names the states and steps that TLC finds there.
// The engine has to have exactly these (D72). `npm run tla` checks the file from the other side.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { initialState, step, type EngineState } from "../../src/engine/engine.js";
import { canonicalState } from "../../src/replay/replay.js";
import { orderId, participantId, price, qty, STP_MODES, type Command, type EngineCommand, type Fill, type SeqNo } from "../../src/domain/types.js";
import { must } from "../support/builders.js";
import { readText } from "../support/text.js";

const expected = JSON.parse(readText("spec/Matching.states.json")) as { orders: number; states: number; steps: number; sha256: string };
const config = readText("spec/Matching.cfg");

const TRADERS = [1, 2];
const PRICES = [1, 2];
const LOTS = [1, 3];
const LIMITS = [1, 4];
const name = (trader: number) => must(participantId(`T${trader}`));

type Order = readonly [id: number, who: number, side: string, price: number, qty: number];
type Trade = readonly [maker: number, taker: number, buyer: number, seller: number, price: number, qty: number];
type Seen = { readonly key: string; readonly state: EngineState; readonly book: readonly Order[]; readonly limit: number; readonly sent: number };

const run = (state: EngineState, command: EngineCommand) => step(state, { seq: (state.lastSeq + 1) as SeqNo, ts: 0, command });

/**
 * Every state that can be reached with this many accepted orders, and every step from one to another, as text. The states alone would
 * not be enough: an order that is refused by mistake could also have been sent before the limit was lowered.
 */
function everything(orders: number, visit: (state: EngineState, book: readonly Order[]) => void = () => {}): { states: ReadonlySet<string>; steps: ReadonlySet<string> } {
  const states = new Set<string>();
  const steps = new Set<string>();
  let next: Seen[] = [];
  const add = (from: string | undefined, state: EngineState, limit: number, sent: number, trades: readonly Trade[]): void => {
    const { bids, asks } = state.book.snapshot();
    const of = (side: string, levels: typeof bids) => levels.flatMap((l) => l.orders.map((o): Order => [o.orderId, Number(o.participant.slice(1)), side, l.price, o.qty]));
    const book = [...of("Buy", bids), ...of("Sell", asks)];
    const key = JSON.stringify([book, TRADERS.map((t) => state.risk.positions.get(name(t)) ?? 0), limit, sent, trades]);
    if (!states.has(key)) next.push({ key, state, book, limit, sent });
    states.add(key);
    if (from !== undefined) steps.add(`${from} ${key}`);
  };
  const setLimit = (state: EngineState, limit: number) => run(state, { type: "ConfigSet", config: { maxAbsPosition: limit } }).state;

  for (const limit of LIMITS) add(undefined, setLimit(initialState(), limit), limit, 0, []);
  while (next.length > 0) {
    const now = next;
    next = [];
    for (const { key, state, book, limit, sent } of now) {
      visit(state, book);
      const send = (command: Command, side: string, more: number): void => {
        const r = run(state, command);
        if (r.outputs[0]?.type === "Rejected") return; // no step in the model
        const owner = new Map(book.map(([id, who]) => [id, who]));
        if ("participant" in command) owner.set(command.orderId, Number(command.participant.slice(1)));
        const fills = r.outputs.filter((o): o is Fill => o.type === "Fill");
        add(key, r.state, limit, sent + more, fills.map((f): Trade => {
          const [maker, taker] = [owner.get(f.makerId) as number, owner.get(f.takerId) as number];
          return [f.makerId, f.takerId, side === "Buy" ? taker : maker, side === "Buy" ? maker : taker, f.price, f.qty];
        }));
      };
      if (sent < orders) {
        for (const who of TRADERS)
          for (const side of ["Buy", "Sell"] as const)
            for (const p of PRICES)
              for (const q of LOTS)
                for (const stp of STP_MODES)
                  for (const type of ["NewLimit", "NewIOC"] as const) send({ type, orderId: must(orderId(sent + 1)), participant: name(who), side, price: must(price(p)), qty: must(qty(q)), stp }, side, 1);
      }
      for (const [id, , side, p, q] of book) {
        send({ type: "Cancel", orderId: must(orderId(id)) }, side, 0);
        for (const newPrice of PRICES) for (const newQty of LOTS) if (newPrice !== p || newQty !== q) send({ type: "Amend", orderId: must(orderId(id)), newPrice: must(price(newPrice)), newQty: must(qty(newQty)) }, side, 0);
      }
      for (const other of LIMITS) if (other !== limit) add(key, setLimit(state, other), other, sent, []);
    }
  }
  return { states, steps };
}

// Only calculation, so the time says something about the computer and nothing about the program. A busy Windows laptop can need many times as long as Linux.
describe("a market where everything is tried", { timeout: 600_000 }, () => {
  it("has the bounds of the TLA+ model", () => {
    const set = (values: readonly (number | string)[]) => `{${values.map((v) => (typeof v === "string" ? `"${v}"` : v)).join(", ")}}`;
    for (const [constant, values] of [["Traders", TRADERS], ["Prices", PRICES], ["Lots", LOTS], ["Limits", LIMITS], ["Modes", STP_MODES]] as const) {
      expect(config).toContain(`  ${constant} = ${set(values)}\n`);
    }
  });

  it("the engine has exactly the states and steps of the TLA+ model", () => {
    const { states, steps } = everything(expected.orders);
    const sha256 = createHash("sha256").update([...steps].sort().join("\n")).digest("hex");
    expect({ orders: expected.orders, states: states.size, steps: steps.size, sha256 }).toEqual(expected);
  });

  // The model knows amends by what should be left, and cancels. So what it says about those holds for amends by the whole quantity, too (D87).
  it("an amend to a whole quantity does what one to the rest of it does, or a cancel if nothing is left of it", () => {
    const seen = { rest: 0, end: 0, refused: 0, afterFills: 0 };
    const withoutCounts = (r: ReturnType<typeof run>) => [canonicalState({ ...r.state, filledCounts: false }), r.state.book.filledList()];
    everything(expected.orders, (state, book) => {
      for (const [id, , , p, q] of book) {
        const filled = state.book.filledOf(must(orderId(id)));
        if (filled > 0) seen.afterFills++;
        for (const newPrice of PRICES) {
          for (let whole = 1; whole <= filled + q + 1; whole++) {
            const asked = { orderId: must(orderId(id)), ...(newPrice === p ? {} : { newPrice: must(price(newPrice)) }) };
            const got = run(state, { type: "Amend", ...asked, newTotalQty: must(qty(whole)) });
            const same = run(state, whole > filled ? { type: "Amend", ...asked, newQty: must(qty(whole - filled)) } : { type: "Cancel", orderId: asked.orderId });
            const [first, ...rest] = got.outputs;
            const [sameFirst, ...sameRest] = same.outputs;
            const extra = whole <= filled ? { byAmend: true } : first?.type === "Amended" ? { filled } : {};
            expect([first, rest]).toEqual([{ ...sameFirst, ...extra }, sameRest]);
            expect(withoutCounts(got)).toEqual(withoutCounts(same));
            seen[first?.type === "Rejected" ? "refused" : whole <= filled ? "end" : "rest"]++;
          }
        }
      }
    });
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(1000);
  });
});
