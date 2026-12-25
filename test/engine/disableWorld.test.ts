// Disabled traders in a small market (D92), in every state that its commands can lead to: not a sample, all of them. Up to three orders of two
// traders at prices that cross, the auction with a random close that is due or not, halted or not, and each of the two disabled or not.

import { describe, expect, it } from "vitest";
import { initialState, isHalted, step, type EngineState } from "../../src/engine/engine.js";
import { canonicalState } from "../../src/replay/replay.js";
import { largeSnapshot, readLargeSnapshot } from "../../src/storage/largeSnapshot.js";
import { decodeSnapshot, encodeSnapshot } from "../../src/storage/snapshot.js";
import { textFile } from "../../src/storage/fs.js";
import { decodeState, encodeState } from "../../src/server/startState.js";
import { price, type EngineCommand, type Output, type ParticipantId, type SeqNo } from "../../src/domain/types.js";
import { buy, cancel, cancelAll, disable, enable, halt, marketBuy, must, operatorCancels, resume, sell } from "../support/builders.js";

const ORDERS = 3;
const [A, B] = ["P1", "P2"] as [ParticipantId, ParticipantId];

const run = (state: EngineState, command: EngineCommand) => step(state, { seq: (state.lastSeq + 1) as SeqNo, ts: 0, command });
/** All of a state but the number of its last event, and since when somebody is disabled. */
const content = (s: EngineState): string => canonicalState(s).replace(/"lastSeq":\d+,/, "").replace(/(\["P\d"),\d+\](?=[^{}]*\}$)/g, "$1]");
const key = (s: EngineState, sent: number): string =>
  `${sent} ${content(s).replace(/"halted":\d+/, "halted")} ${s.phase.kind === "ClosingAuction" && s.phase.stage.kind === "RandomClose" ? Math.max(0, s.phase.stage.closeAt - s.lastSeq - 1) : ""}`.replace(/(\[\d+,\d+\]),\d+,(\[)/, "$1,-,$2");

const phases: readonly EngineCommand[] = [
  { type: "PhaseChange", to: "AuctionInput", referencePrice: must(price(100)), bandPercent: 5 },
  { type: "PhaseChange", to: "AuctionNoCancel" },
  { type: "PhaseChange", to: "AuctionRandomClose", seed: 1, window: 2 }, // not at the next event, but at the one after it
];
const ordersOf = (who: ParticipantId, id: number): EngineCommand[] => (who === A ? [buy(id, 101, 2, A), sell(id, 102, 1, A)] : [sell(id, 99, 1, B), marketBuy(id, 1, B)]);
const orders = (sent: number): EngineCommand[] => (sent === ORDERS ? [] : [...ordersOf(A, sent + 1), ...ordersOf(B, sent + 1)]);
const rest = (sent: number): EngineCommand[] => [...Array.from({ length: sent }, (_, i) => cancel(i + 1)), ...phases, halt, resume, disable(A), enable(A), disable(B), enable(B)];

function everyState(): { readonly state: EngineState; readonly sent: number }[] {
  const seen = new Set<string>();
  const all: { state: EngineState; sent: number }[] = [];
  let next = [{ state: initialState(), sent: 0 }];
  while (next.length > 0) {
    const now = next.filter(({ state, sent }) => {
      const k = key(state, sent);
      return !seen.has(k) && seen.add(k);
    });
    for (const s of now) all.push(s);
    next = now.flatMap(({ state, sent }) => [...orders(sent).map((c) => ({ state: run(state, c).state, sent: sent + 1 })), ...rest(sent).map((c) => ({ state: run(state, c).state, sent }))]);
  }
  return all;
}
const states = everyState();
const openOf = (s: EngineState, who: ParticipantId): number => {
  let n = 0;
  for (const side of ["Buy", "Sell"] as const) s.book.eachOrder(side, (_price, o) => void (o.participant === who && n++));
  if (s.phase.kind === "ClosingAuction") n += s.phase.atAuction.filter((o) => o.participant === who).length;
  return n;
};
const isDue = (s: EngineState): boolean => s.phase.kind === "ClosingAuction" && s.phase.stage.kind === "RandomClose" && s.lastSeq + 1 >= s.phase.stage.closeAt;

describe("every state of a small market", { timeout: 600_000 }, () => {
  it("there are many of them: nobody disabled, one or both, in every part of the auction, halted or not, with orders of the other one", () => {
    const kinds = new Set(states.map(({ state }) => `${state.phase.kind === "ClosingAuction" ? state.phase.stage.kind : state.phase.kind}${isDue(state) ? " due" : ""}${isHalted(state) ? " halted" : ""}, ${[...state.disabled.keys()].sort().join("+")}${openOf(state, A) + openOf(state, B) > 0 ? ", orders" : ""}`));
    for (const phase of ["Continuous", "Input", "NoCancel", "RandomClose", "RandomClose due", "Closed"]) for (const h of ["", " halted"]) for (const who of ["", A, B]) expect(kinds).toContain(`${phase}${h}, ${who}, orders`);
    expect(states.length).toBeGreaterThan(5_000);
  });

  it("whoever is disabled has no open order, and no order of his gets in; whatever he sends changes nothing", () => {
    let refused = 0;
    for (const { state, sent } of states) {
      for (const who of state.disabled.keys()) {
        expect(openOf(state, who), content(state)).toBe(0);
        if (sent === ORDERS || isDue(state)) continue; // an auction that is due closes before every event
        for (const c of [...ordersOf(who, sent + 1), cancelAll(who as string)]) {
          const r = run(state, c);
          expect(r.outputs.some((o) => ["Accepted", "Fill", "Cancelled"].includes(o.type)), `${content(state)} ${JSON.stringify(c)}`).toBe(false);
          if ("side" in c) expect(r.outputs).toEqual([{ type: "Rejected", orderId: sent + 1, reason: isHalted(state) ? "market halted" : "trader disabled" }]);
          expect(content(r.state)).toBe(content(state));
          refused++;
        }
      }
    }
    expect(refused).toBeGreaterThan(2_000);
  });

  it("for everybody else nothing is different: the same answers as if the other one had only had his orders cancelled", () => {
    let same = 0;
    for (const { state, sent } of states) {
      const [out, other] = [[...state.disabled.keys()][0], state.disabled.size === 1 && state.disabled.has(A) ? B : A];
      if (out === undefined || state.disabled.size !== 1) continue;
      const free = { ...state, disabled: new Map() };
      for (const c of [...(sent === ORDERS ? [] : ordersOf(other, sent + 1)), ...Array.from({ length: sent }, (_, i) => cancel(i + 1)), ...phases, halt, resume, cancelAll(other as string)]) {
        const [a, b] = [run(state, c), run(free, c)];
        expect(a.outputs, `${content(state)} ${JSON.stringify(c)}`).toEqual(b.outputs);
        expect(content({ ...a.state, disabled: new Map() })).toBe(content(b.state));
        expect([...a.state.disabled.keys()]).toEqual([out]); // only an Enable changes that
        same++;
      }
    }
    expect(same).toBeGreaterThan(10_000);
  });

  it("to disable is to cancel all of his orders as the operator does, and one thing more; to enable takes away only that", () => {
    for (const { state } of states) {
      const [off, cancelled] = [run(state, disable(A)), run(state, operatorCancels(A as string))];
      const since = state.disabled.get(A) ?? state.lastSeq + 1;
      const at = off.outputs.findIndex((o) => o.type === "Disabled"); // an auction that was due has closed before it
      expect(off.outputs[at]).toEqual({ type: "Disabled", since });
      expect(off.outputs.filter((o: Output) => o.type !== "Disabled")).toEqual(cancelled.outputs);
      expect(content({ ...off.state, disabled: new Map() })).toBe(content({ ...cancelled.state, disabled: new Map() }));
      expect(off.state.disabled).toEqual(new Map([...state.disabled, [A, since]]));
      if (isDue(off.state)) continue;
      const on = run(off.state, enable(A));
      expect(on.outputs).toEqual([{ type: "Enabled", since }]);
      expect(content(on.state)).toBe(content({ ...off.state, disabled: new Map([...off.state.disabled].filter(([who]) => who !== A)) }));
      if (!isDue(on.state)) expect(run(on.state, enable(A)).outputs).toEqual([{ type: "Enabled", since: null }]);
    }
  });

  it("whoever is disabled stays it when the state is written down and read again, in all three formats", () => {
    for (const [i, { state }] of states.entries()) {
      if (i % 5 !== 0) continue;
      const small = decodeSnapshot(encodeSnapshot(state));
      const pieces: string[] = [];
      largeSnapshot(state, undefined, (p) => pieces.push(p));
      const large = readLargeSnapshot(textFile(pieces.join("")));
      const page = decodeState(JSON.parse(JSON.stringify(encodeState(state, "00000000", (JSON.parse(encodeSnapshot(state)) as { hash: string }).hash))));
      if (!small.ok || !large.ok || !page.ok) throw new Error(`can't be read again: ${content(state)}`);
      for (const read of [small.value, large.value.state, page.value.state]) {
        expect(new Map([...read.disabled].sort())).toEqual(new Map([...state.disabled].sort()));
        expect(canonicalState(read)).toBe(canonicalState(state));
      }
    }
  });
});
