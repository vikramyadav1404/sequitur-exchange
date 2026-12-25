// Halts and mass cancels in a small market (D88), in every state that its commands can lead to: not a sample, all of them. Up to three orders of
// two traders at prices that cross, every phase, a random close that is due or not, halted or not.

import { describe, expect, it } from "vitest";
import { initialState, isHalted, step, type EngineState } from "../../src/engine/engine.js";
import { canonicalState } from "../../src/replay/replay.js";
import { largeSnapshot, readLargeSnapshot } from "../../src/storage/largeSnapshot.js";
import { decodeSnapshot, encodeSnapshot } from "../../src/storage/snapshot.js";
import { textFile } from "../../src/storage/fs.js";
import { decodeState, encodeState } from "../../src/server/startState.js";
import { orderId, price, type EngineCommand, type Output, type ParticipantId, type SeqNo } from "../../src/domain/types.js";
import { amendWhole, buy, cancel, cancelAll, cancelEverybody, halt, marketBuy, must, operatorCancels, resume, sell } from "../support/builders.js";

const ORDERS = 3;
const [A, B] = ["P1", "P2"];

const run = (state: EngineState, command: EngineCommand) => step(state, { seq: (state.lastSeq + 1) as SeqNo, ts: 0, command });
/** All of a state but the number of its last event. */
const content = (s: EngineState): string => canonicalState(s).replace(/"lastSeq":\d+,/, "");
/** The same without what depends on when it was: how far the random close is away counts, and not its number. */
const key = (s: EngineState, sent: number): string =>
  `${sent} ${content(s).replace(/"halted":\d+/, "halted")} ${s.phase.kind === "ClosingAuction" && s.phase.stage.kind === "RandomClose" ? Math.max(0, s.phase.stage.closeAt - s.lastSeq - 1) : ""}`.replace(/(\[\d+,\d+\]),\d+,(\[)/, "$1,-,$2");

const phases: readonly EngineCommand[] = [
  { type: "PhaseChange", to: "PreOpen" },
  { type: "PhaseChange", to: "Continuous" },
  { type: "PhaseChange", to: "AuctionInput", referencePrice: must(price(100)), bandPercent: 5 },
  { type: "PhaseChange", to: "AuctionNoCancel" },
  { type: "PhaseChange", to: "AuctionRandomClose", seed: 1, window: 2 }, // not at the next event, but at the one after it
  { type: "PhaseChange", to: "Closed" },
];
/** Every command that could come next, if `sent` orders have been sent. */
const orders = (sent: number): EngineCommand[] => (sent === ORDERS ? [] : [buy(sent + 1, 101, 2, A), sell(sent + 1, 99, 1, B), sell(sent + 1, 102, 1, A), marketBuy(sent + 1, 1, B)]);
const changes = (sent: number): EngineCommand[] => Array.from({ length: sent }, (_, i) => [cancel(i + 1), amendWhole(i + 1, 1)]).flat();
const stops = [halt, resume, cancelAll(A as string), operatorCancels(B as string), cancelEverybody];

/** Every state that there is, with the number of orders that were sent, the shortest way to it first. */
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
    next = now.flatMap(({ state, sent }) => [
      ...orders(sent).map((c) => ({ state: run(state, c).state, sent: sent + 1 })),
      ...[...changes(sent), ...phases, ...stops].map((c) => ({ state: run(state, c).state, sent })),
    ]);
  }
  return all;
}
const states = everyState();

type Open = { readonly id: number; readonly who: ParticipantId };
const open = (s: EngineState): Open[] => {
  const list: Open[] = [];
  for (const side of ["Buy", "Sell"] as const) s.book.eachOrder(side, (_price, o) => list.push({ id: o.orderId, who: o.participant }));
  if (s.phase.kind === "ClosingAuction") for (const o of s.phase.atAuction) list.push({ id: o.orderId, who: o.participant });
  return list;
};
const isRefused = (outputs: readonly Output[]): boolean => ["Rejected", "PhaseChangeRejected", "CancelAllRejected"].includes(outputs.at(-1)?.type ?? "");
const isDue = (s: EngineState): boolean => s.phase.kind === "ClosingAuction" && s.phase.stage.kind === "RandomClose" && s.lastSeq + 1 >= s.phase.stage.closeAt;

describe("every state of a small market", { timeout: 600_000 }, () => {
  it("there are many of them: every phase, halted or not, with a close that is due or not, with and without orders", () => {
    expect(states.length).toBeGreaterThan(9_000);
    const kinds = new Set(states.map(({ state }) => `${state.phase.kind === "ClosingAuction" ? state.phase.stage.kind : state.phase.kind}${isDue(state) ? " due" : ""}${isHalted(state) ? " halted" : ""}${open(state).length > 1 ? " with orders" : ""}`));
    for (const phase of ["PreOpen", "Continuous", "Input", "NoCancel", "RandomClose", "RandomClose due", "Closed"]) for (const h of ["", " halted"]) for (const o of ["", " with orders"]) expect(kinds, phase).toContain(`${phase}${h}${o}`);
  });

  it("in a halted market nothing trades and nothing is taken or changed, whatever comes; and what is refused changes nothing", () => {
    for (const { state, sent } of states) {
      if (!isHalted(state)) continue;
      for (const c of [...orders(sent), ...changes(sent), ...phases, halt, cancelAll(A as string), cancelEverybody]) {
        const r = run(state, c);
        expect(r.outputs.some((o) => ["Fill", "Accepted", "Amended"].includes(o.type)), `${content(state)} ${JSON.stringify(c)}`).toBe(false);
        if (("side" in c || c.type === "Amend") && r.outputs[0]?.type !== "Rejected") throw new Error(`${JSON.stringify(c)} was not refused in ${content(state)}`);
        if (isRefused(r.outputs)) expect(content(r.state)).toBe(content(state));
        expect(isHalted(r.state)).toBe(true); // only a resume ends it
      }
    }
  });

  it("a halt takes away and gives nothing: whatever is accepted in it has the same answer without it", () => {
    let same = 0;
    for (const { state, sent } of states) {
      if (!isHalted(state) || isDue(state)) continue; // without the halt an auction that is due would close first
      const free = run(state, resume).state;
      const earlier = { ...free, lastSeq: state.lastSeq };
      for (const c of [...orders(sent), ...changes(sent), ...phases, cancelAll(A as string), cancelEverybody]) {
        const [inHalt, without] = [run(state, c), run(earlier, c)];
        if (isRefused(inHalt.outputs)) continue;
        expect(inHalt.outputs, `${content(state)} ${JSON.stringify(c)}`).toEqual(without.outputs);
        same++;
      }
    }
    expect(same).toBeGreaterThan(10_000);
  });

  it("a halt and its end leave everything as it was, and each of them can come twice", () => {
    for (const { state } of states) {
      const halted = run(state, halt).state;
      const after = run(halted, resume).state;
      expect(content(after)).toBe(content(state).replace(/,"halted":\d+/, ""));
      expect(content(run(halted, halt).state)).toBe(content(halted));
      // A resume is an event like any other: if an auction is due by then, and the market is not halted, it closes before it.
      if (!isDue(after)) expect(content(run(after, resume).state)).toBe(content(after));
    }
  });

  it("a mass cancel is the same as one cancel after the other, and says the same; where a participant can't cancel one order, he can't cancel all", () => {
    for (const { state } of states) {
      if (isDue(state)) continue; // the first cancel would close the auction, and the others would come after it
      const allowed = !(state.phase.kind === "ClosingAuction" && state.phase.stage.kind !== "Input");
      for (const [c, isWanted] of [[cancelAll(A as string), (o: Open) => o.who === A], [operatorCancels(B as string), (o: Open) => o.who === B], [cancelEverybody, () => true]] as const) {
        const r = run(state, c);
        const wanted = open(state).filter(isWanted);
        if (!allowed && c.type === "CancelAll") {
          expect(r.outputs).toEqual([{ type: "CancelAllRejected", reason: "wrong phase" }]);
          expect(content(r.state)).toBe(content(state));
          continue;
        }
        expect(open(r.state)).toEqual(open(state).filter((o) => !isWanted(o)));
        expect(r.outputs.at(-1)).toEqual({ type: "AllCancelled", orders: wanted.length });
        expect(r.outputs.slice(0, -1).map((o) => (o.type === "Cancelled" ? o.orderId : o.type))).toEqual(wanted.map((o) => o.id));
        if (!allowed) continue;
        let one = state;
        const outputs: Output[] = [];
        for (const { id } of wanted) {
          const next = run(one, { type: "Cancel", orderId: must(orderId(id)) });
          one = next.state;
          for (const o of next.outputs) outputs.push(o);
        }
        expect(outputs).toEqual(r.outputs.slice(0, -1));
        expect(content(one)).toBe(content(r.state));
      }
    }
  });

  it("whatever is halted stays halted when it is written down and read again, in all three formats", () => {
    for (const [i, { state }] of states.entries()) {
      if (i % 7 !== 0) continue;
      const small = decodeSnapshot(encodeSnapshot(state));
      const pieces: string[] = [];
      largeSnapshot(state, undefined, (p) => pieces.push(p));
      const large = readLargeSnapshot(textFile(pieces.join("")));
      const reply = JSON.parse(JSON.stringify(encodeState(state, "00000000", (JSON.parse(encodeSnapshot(state)) as { hash: string }).hash))) as unknown;
      const page = decodeState(reply);
      if (!small.ok || !large.ok || !page.ok) throw new Error(`can't be read again: ${content(state)}`);
      for (const read of [small.value, large.value.state, page.value.state]) {
        expect(read.haltedAt).toBe(state.haltedAt);
        expect(canonicalState(read)).toBe(canonicalState(state));
      }
    }
  });
});
