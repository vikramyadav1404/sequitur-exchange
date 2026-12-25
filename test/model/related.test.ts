// Two markets whose inputs are related in a known way must give answers that are related in the same way (D71).
// This needs no right answer from anywhere: a mistake that treats two equal things differently shows by itself.

import { describe, expect, it } from "vitest";
import { initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { canonicalState, stateHash } from "../../src/replay/replay.js";
import { decodeSnapshot, encodeSnapshot } from "../../src/storage/snapshot.js";
import { valid } from "../../src/sim/commands.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { marketMix } from "../../src/sim/marketMix.js";
import { LEGACY_PARTICIPANT, ref, type EngineCommand, type OrderId, type Output, type Qty, type SeqNo, type Side } from "../../src/domain/types.js";

const LOGS = Number(process.env["MODEL_LOGS"] ?? 200);
const EVENTS = 150;
const seeds = Array.from({ length: LOGS }, (_, i) => i + 1);

type Run = { readonly answers: readonly (readonly Output[])[]; readonly state: EngineState };
function run(commands: readonly EngineCommand[], ts: (i: number) => number = () => 0): Run {
  let state = initialState();
  const answers = commands.map((command, i) => {
    const r = stepInPlace(state, { seq: (i + 1) as SeqNo, ts: ts(i), ...(ts(i) === 0 ? {} : { ref: valid(ref(`r${i}`)) }), command });
    state = r.state;
    return r.outputs;
  });
  return { answers, state };
}

/** Changes every price, quantity, name, order id and side of a command or an output in the same way. */
type Change = { price?: (n: number) => number; qty?: (n: number) => number; name?: (s: string) => string; id?: (n: number) => number; side?: (s: Side) => Side };
const PRICES = new Set(["price", "newPrice", "refPrice"]);
const LOTS = new Set(["qty", "newQty", "newTotalQty", "filled", "by", "remainingQty", "volume", "maxOrderQty", "maxAbsPosition"]);
function apply<T>(x: T, c: Change): T {
  const go = (v: unknown, key: string): unknown => {
    if (Array.isArray(v)) return v.map((e) => go(e, key));
    if (typeof v === "object" && v !== null) {
      return Object.fromEntries(Object.entries(v).map(([k, e]) => [key === "perParticipant" && c.name !== undefined ? c.name(k) : k, go(e, k)]));
    }
    if (typeof v === "number" && PRICES.has(key)) return c.price?.(v) ?? v;
    if (typeof v === "number" && LOTS.has(key)) return c.qty?.(v) ?? v;
    if (typeof v === "string" && key === "participant") return c.name?.(v) ?? v;
    if (typeof v === "number" && (key === "orderId" || key === "makerId" || key === "takerId")) return c.id?.(v) ?? v;
    if (typeof v === "string" && key === "side") return c.side?.(v as Side) ?? v;
    return v;
  };
  return go(x, "") as T;
}
const same = (seed: number, commands: readonly EngineCommand[], other: readonly EngineCommand[], c: Change): void => {
  const [a, b] = [run(commands).answers, run(other).answers];
  // A mass cancel names the buys before the sells (D88). That is only the order in which it tells of them.
  const inAnyOrder = (outputs: unknown, i: number) => (/CancelAll|OperatorCancel|Disable/.test((commands[i] as EngineCommand).type) ? (outputs as unknown[]).map((o) => JSON.stringify(o)).sort() : outputs);
  a.forEach((outputs, i) => expect(inAnyOrder(b[i], i), `seed ${seed}, event ${i + 1}: ${JSON.stringify(commands[i])}`).toEqual(inAnyOrder(apply(outputs, c), i)));
};
/** The same without the numbers of the events that have halted the market or disabled somebody. */
const withoutPlaces = <T>(x: T): T => JSON.parse(JSON.stringify(x).replace(/"since":\d+/g, '"since":1')) as T;

describe.each([
  ["related markets", (seed: number) => marketMix(seed, EVENTS)],
  ["related markets in which orders are changed while they are filled", (seed: number) => amendMix(seed, EVENTS)], // D87
  ["related markets that are halted, and in which somebody cancels all orders", (seed: number) => haltMix(seed, EVENTS)], // D88
  ["related markets in which traders are disabled and come back", (seed: number) => haltMix(seed, EVENTS, true)], // D92
] as const)("%s", { timeout: 3_600_000 }, (_name, mix) => {

  it("names of traders and numbers of orders change nothing but themselves, even if later orders have smaller numbers", () => {
    const c: Change = { name: (s) => (s === LEGACY_PARTICIPANT ? s : `z${[...s].reverse().join("")}`), id: (n) => 5_000_000 - n };
    for (const seed of seeds) {
      const commands = mix(seed);
      same(seed, commands, commands.map((x) => apply(x, c)), c);
    }
  });

  it("the same market at a price that is higher by the same number of ticks", () => {
    const c: Change = { price: (n) => n + 7_000 };
    for (const seed of seeds) {
      // The band is a share of the reference price, so the logs with an auction are not related in this way.
      const commands = mix(seed).filter((x) => x.type !== "PhaseChange");
      same(seed, commands, commands.map((x) => apply(x, c)), c);
    }
  });

  it("every quantity and every limit times 1000", () => {
    const c: Change = { qty: (n) => n * 1000 };
    for (const seed of seeds) {
      const commands = mix(seed);
      same(seed, commands, commands.map((x) => apply(x, c)), c);
    }
  });

  it("buyers and sellers exchanged, and the prices turned over: continuous trading knows no side that is better", () => {
    const c: Change = { side: (s) => (s === "Buy" ? "Sell" : "Buy"), price: (n) => 20_000 - n };
    for (const seed of seeds) {
      const commands = mix(seed).filter((x) => x.type !== "PhaseChange");
      same(seed, commands, commands.map((x) => apply(x, c)), c);
    }
  });

  it("commands that are refused in between change nothing for the others, and every order can be sent twice", () => {
    const nobody = 9_999_999 as OrderId;
    const refused = (x: EngineCommand, i: number): EngineCommand => (x.type.startsWith("New") ? x : i % 2 === 0 ? { type: "Cancel", orderId: nobody } : { type: "Amend", orderId: nobody, newQty: 1 as Qty });
    for (const seed of seeds) {
      // The random close comes at an event number that is drawn when it begins, so there every event counts, a refused one too (D42).
      const commands = mix(seed).filter((x) => x.type !== "PhaseChange" || x.to !== "AuctionRandomClose");
      const [plain, mixed] = [run(commands), run(commands.flatMap((x, i) => [x, refused(x, i)]))];
      mixed.answers.forEach((outputs, i) => {
        if (i % 2 === 0) expect(withoutPlaces(outputs), `seed ${seed}, event ${i / 2 + 1}`).toEqual(withoutPlaces(plain.answers[i / 2]));
        else expect(outputs.map((o) => o.type)).toEqual(["Rejected"]);
      });
      const text = (s: EngineState) => canonicalState(s).replace(/"lastSeq":\d+/, "").replace(/"halted":\d+/, '"halted"').replace(/(\["T\d"),\d+\](?=[^{}]*\}$)/g, "$1]");
      expect(text(mixed.state)).toBe(text(plain.state));
    }
  });

  it("the time and the reference of a command change nothing", () => {
    for (const seed of seeds) {
      const commands = mix(seed);
      const [a, b] = [run(commands), run(commands, (i) => 1_900_000_000_000 - i * 17)];
      expect(b.answers).toEqual(a.answers);
      expect(stateHash(b.state)).toBe(stateHash(a.state));
    }
  });

  it("a market that is written down and read again after every event goes on in the same way", () => {
    for (const seed of seeds.slice(0, Math.ceil(LOGS / 4))) {
      const commands = mix(seed);
      const straight = run(commands);
      let state = initialState();
      commands.forEach((command, i) => {
        const read = decodeSnapshot(encodeSnapshot(state));
        if (!read.ok) throw new Error(read.error);
        const r = stepInPlace(read.value, { seq: (i + 1) as SeqNo, ts: 0, command });
        expect(r.outputs, `seed ${seed}, event ${i + 1}`).toEqual(straight.answers[i]);
        state = r.state;
      });
      expect(stateHash(state)).toBe(stateHash(straight.state));
    }
  });
});
