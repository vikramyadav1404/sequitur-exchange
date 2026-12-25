// What anybody can check who only sees the commands, the answers and the public state (D71). Nothing here knows how the engine works
// or computes an answer by itself. MODEL_LOGS=20000 runs more logs than usual.

import { describe, expect, it } from "vitest";
import { initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { canonicalState } from "../../src/replay/replay.js";
import { limitsFor } from "../../src/risk/riskGate.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { marketMix } from "../../src/sim/marketMix.js";
import { randomCommands } from "../../src/sim/logText.js";
import { isNewOrder, LEGACY_PARTICIPANT, type EngineCommand, type OrderId, type Output, type ParticipantId, type Price, type SeqNo, type Side } from "../../src/domain/types.js";

const LOGS = Number(process.env["MODEL_LOGS"] ?? 300);
const EVENTS = 200;

type Sent = { who: ParticipantId; side: Side; price: Price | undefined; came: number; left: number; asked: number; traded: number };
type Seen = { readonly id: OrderId; readonly side: Side; readonly price: Price; readonly qty: number; readonly who: ParticipantId };
const restingIn = (s: EngineState): Seen[] => {
  const { bids, asks } = s.book.snapshot();
  const of = (side: Side, levels: typeof bids) => levels.flatMap((l) => l.orders.map((o) => ({ id: o.orderId, side, price: l.price, qty: o.qty, who: o.participant })));
  return [...of("Buy", bids), ...of("Sell", asks)];
};
const waitingIn = (s: EngineState) => (s.phase.kind === "ClosingAuction" ? s.phase.atAuction : []);
const changed = (a: string, b: string): boolean => a.replace(/"lastSeq":\d+/, "") !== b.replace(/"lastSeq":\d+/, "");

/** How far everybody would get on each side if all of his open orders of that side filled. */
function reaches(s: EngineState): Map<string, number> {
  const all = new Map<string, number>();
  const add = (who: string, side: Side, lots: number) => all.set(`${who}/${side}`, (all.get(`${who}/${side}`) ?? 0) + lots);
  for (const [who, position] of s.risk.positions) {
    add(who, "Buy", position);
    add(who, "Sell", -position);
  }
  for (const o of restingIn(s)) add(o.who, o.side, o.qty);
  for (const o of waitingIn(s)) add(o.participant, o.side, o.qty);
  return all;
}

/** Checks one log and returns how often the interesting things have happened. */
function watch(commands: readonly EngineCommand[]) {
  const seen = { fills: 0, refused: 0, beyondLimit: 0, cameBack: 0, halted: 0, cancelledTogether: 0, disabled: 0 };
  let haltedSince: number | undefined; // counted here, from the commands alone
  const disabled = new Map<ParticipantId, number>(); // the same
  let state = initialState();
  const sent = new Map<OrderId, Sent>();
  commands.forEach((command, i) => {
    const at = `event ${i + 1}, ${JSON.stringify(command)}`;
    const must = (good: boolean, what: string): void => {
      if (!good) throw new Error(`${what}: ${at}`);
    };
    const before = {
      text: canonicalState(state), resting: restingIn(state), waiting: waitingIn(state), reach: reaches(state), risk: state.risk,
      auction: state.phase.kind === "ClosingAuction", input: state.phase.kind === "ClosingAuction" && state.phase.stage.kind === "Input",
    };
    const r = stepInPlace(state, { seq: (i + 1) as SeqNo, ts: 0, command });
    state = r.state;
    const text = canonicalState(state);
    const answered = (type: Output["type"]) => r.outputs.find((o) => o.type === type && "orderId" in o && "orderId" in command && o.orderId === command.orderId);

    // A command that is refused changes nothing but the number of the last event.
    if (r.outputs.length > 0 && r.outputs.every((o) => o.type === "Rejected" || o.type === "PhaseChangeRejected" || o.type === "CancelAllRejected")) {
      seen.refused++;
      must(!changed(before.text, text), "a refused command has changed the state");
    }

    // D88: from a halt to the next resume nothing trades, nobody is let in, and every new order and every amend hears why.
    const isHalted = haltedSince !== undefined;
    if (isHalted) seen.halted++;
    for (const o of r.outputs) must(!isHalted || !["Fill", "Accepted", "Amended", "Reduced"].includes(o.type), `${o.type} in a halted market`);
    if ("orderId" in command && command.type !== "Cancel") {
      const reason = r.outputs.flatMap((o) => (o.type === "Rejected" ? [o.reason] : []));
      must(isHalted ? r.outputs.length === 1 && reason[0] === "market halted" : !reason.includes("market halted"), "refused because of a halt, and there is none, or the other way round");
    }
    if (command.type === "Halt") {
      haltedSince ??= i + 1;
      must(r.outputs.length === 1 && r.outputs[0]?.type === "Halted" && r.outputs[0].since === haltedSince, "the answer to a halt is wrong");
    }
    if (command.type === "Resume") {
      const last = r.outputs.at(-1);
      must(last?.type === "Resumed" && last.since === (haltedSince ?? null), "the answer to a resume is wrong");
      haltedSince = undefined;
    }
    // D92: whoever is disabled has no open order, nothing of his gets in, and nobody else hears that he is disabled.
    if (command.type === "Disable") {
      const since = disabled.get(command.participant) ?? i + 1;
      disabled.set(command.participant, since);
      const at = r.outputs.findIndex((o) => o.type === "Disabled");
      must(JSON.stringify(r.outputs[at]) === JSON.stringify({ type: "Disabled", since }), "the answer to a Disable is wrong");
      const [gone, last] = [r.outputs.slice(at + 1, -1), r.outputs.at(-1)];
      must(gone.every((o) => o.type === "Cancelled") && last?.type === "AllCancelled" && last.orders === gone.length, "it does not say what it has cancelled");
    }
    if (command.type === "Enable") {
      must(JSON.stringify(r.outputs.at(-1)) === JSON.stringify({ type: "Enabled", since: disabled.get(command.participant) ?? null }), "the answer to an Enable is wrong");
      disabled.delete(command.participant);
    }
    must(![...restingIn(state).map((o) => o.who), ...waitingIn(state).map((o) => o.participant)].some((who) => disabled.has(who)), "somebody who is disabled has an open order");
    if (isNewOrder(command) && !isHalted) must(r.outputs.some((o) => o.type === "Rejected" && o.reason === "trader disabled") === disabled.has(command.participant), "refused because he is disabled, and he is not, or the other way round");
    if (disabled.size > 0) seen.disabled++;
    // A mass cancel ends every order that it is about and no other one, and it says of each of them what was left, and how many it were.
    if (command.type === "CancelAll" || command.type === "OperatorCancel") {
      const isWanted = (who: ParticipantId) => (command.type === "OperatorCancel" && command.everybody === true) || who === command.participant;
      const open = (list: readonly Seen[], waiting: ReturnType<typeof waitingIn>) => [...list.map((o) => ({ id: o.id, who: o.who, qty: o.qty })), ...waiting.map((o) => ({ id: o.orderId, who: o.participant, qty: o.qty }))];
      const now = open(restingIn(state), waitingIn(state));
      const last = r.outputs.at(-1);
      if (last?.type === "CancelAllRejected") must(command.type === "CancelAll" && before.auction && !before.input, "a participant can't cancel all orders where he could cancel each of them");
      else if (r.outputs.some((o) => o.type === "PhaseChanged")) must(!now.some((o) => isWanted(o.who)), "an order is still there"); // the auction has closed before it, so the orders are not the ones from before
      else {
        const was = open(before.resting, before.waiting);
        const gone = was.filter((o) => isWanted(o.who));
        must(JSON.stringify(now) === JSON.stringify(was.filter((o) => !isWanted(o.who))), "an order is still there, or somebody else's is gone");
        must(JSON.stringify(r.outputs) === JSON.stringify([...gone.map((o) => ({ type: "Cancelled", orderId: o.id, remainingQty: o.qty })), { type: "AllCancelled", orders: gone.length }]), "it does not say exactly what it has cancelled");
        if (gone.length > 1) seen.cancelledTogether++;
      }
    }

    const amended = answered("Amended");
    if (answered("Accepted") !== undefined && isNewOrder(command)) {
      sent.set(command.orderId, { who: command.participant, side: command.side, price: "price" in command ? command.price : undefined, came: command.qty, left: 0, asked: command.qty, traded: 0 });
    }
    // Whoever is let in is not larger than allowed and, in continuous trading, not further from the last trade than the collar.
    if ("orderId" in command && command.type !== "Cancel" && (answered("Accepted") ?? amended) !== undefined) {
      const who = command.type === "Amend" ? (before.resting.find((x) => x.id === command.orderId) as Seen).who : command.participant;
      const [lots, wanted] = command.type === "Amend" ? [command.newTotalQty ?? command.newQty, command.newPrice] : [command.qty, "price" in command ? command.price : undefined];
      must((lots ?? 0) <= (limitsFor(before.risk.config, who).maxOrderQty ?? Infinity), "let in although it is too large");
      const { collarTicks = Infinity } = before.risk.config;
      const lastPrice = before.risk.lastTradePrice;
      must(before.auction || wanted === undefined || lastPrice === undefined || Math.abs(wanted - lastPrice) <= collarTicks, "let in although it is outside the collar");
    }
    if (amended?.type === "Amended") {
      const o = sent.get(amended.orderId) as Sent;
      o.came += amended.qty - (before.resting.find((x) => x.id === amended.orderId) as Seen).qty;
      o.price = amended.price;
      // What the sender wants to have in all (D87). An older amend says only what should be left.
      if (command.type === "Amend") o.asked = command.newTotalQty ?? (command.newQty === undefined ? o.asked : o.traded + command.newQty);
      must(command.type !== "Amend" || command.newTotalQty === undefined || (amended.filled === o.traded && o.traded + amended.qty === command.newTotalQty), "the whole order is not what it has traded and what is left");
    }
    for (const o of r.outputs) {
      if (o.type !== "Cancelled" || o.byAmend !== true) continue;
      must(command.type === "Amend" && command.newTotalQty !== undefined && command.newTotalQty <= (sent.get(o.orderId) as Sent).traded, "ended by an amend, although it has not traded that much");
    }

    // Trades: at a price that both accept, best price first, and never with oneself in continuous trading.
    let previous: { price: number; side: Side } | undefined;
    let last = before.risk.lastTradePrice;
    for (const f of r.outputs) {
      if (f.type !== "Fill") continue;
      seen.fills++;
      last = f.price;
      const [maker, taker] = [sent.get(f.makerId) as Sent, sent.get(f.takerId) as Sent];
      maker.left += f.qty;
      taker.left += f.qty;
      maker.traded += f.qty;
      taker.traded += f.qty;
      must(maker.traded <= maker.asked && taker.traded <= taker.asked, "somebody has got more than he wants in all");
      must(maker.side !== taker.side, "a trade between two orders of one side");
      for (const o of [maker, taker]) must(o.price === undefined || (o.side === "Buy" ? f.price <= o.price : f.price >= o.price), "somebody has got a worse price than his limit");
      if (f.auction === true) continue;
      must(maker.who !== taker.who || maker.who === LEGACY_PARTICIPANT, "a trader has traded with himself");
      must(before.resting.some((x) => x.id === f.makerId && x.price === f.price), "a trade at another price than the one of the resting order");
      must(previous === undefined || (maker.side === "Buy" ? f.price <= previous.price : f.price >= previous.price), "a better price came after a worse one");
      previous = { price: f.price, side: maker.side };
      // Nobody who came earlier at the same price, or who has a better one, is passed over: he is not in the book any more.
      const passed = before.resting.slice(0, before.resting.findIndex((x) => x.id === f.makerId)).filter((x) => x.side === maker.side);
      const now = new Set(state.book.snapshot()[maker.side === "Buy" ? "bids" : "asks"].flatMap((l) => l.orders.map((o) => o.orderId)));
      must(passed.every((x) => !now.has(x.id)), "somebody with priority was passed over");
    }
    must(state.risk.lastTradePrice === last, "the last trade price is not the price of the last trade");

    // No lot appears or disappears: what came in is traded, cancelled, reduced or still open.
    for (const o of r.outputs) {
      if (o.type === "Cancelled") (sent.get(o.orderId) as Sent).left += o.remainingQty;
      if (o.type === "Reduced") {
        const s = sent.get(o.orderId) as Sent;
        s.left += o.by;
        s.asked -= o.by; // the order itself is smaller now
      }
    }
    const open = new Map<OrderId, number>();
    for (const o of [...restingIn(state), ...waitingIn(state).map((x) => ({ id: x.orderId, side: x.side, price: undefined, qty: x.qty, who: x.participant }))]) {
      const s = sent.get(o.id) as Sent;
      must(!open.has(o.id) && o.qty > 0 && s.side === o.side && s.who === o.who && s.price === o.price, `order ${o.id} is there twice, has no lots, or is not what was sent`);
      open.set(o.id, o.qty);
    }
    for (const [id, o] of sent) {
      must(o.came === o.left + (open.get(id) ?? 0), `lots of order ${id} have appeared or disappeared`);
      if (!open.has(id)) sent.set(id, { ...o, came: 0, left: 0 }); // it is finished
    }
    must([...state.risk.positions.values()].reduce((a, b) => a + b, 0) === 0, "the positions do not add up to 0");
    const { bids, asks } = state.book.snapshot();
    must(state.phase.kind === "ClosingAuction" || bids[0] === undefined || asks[0] === undefined || bids[0].price < asks[0].price, "the book is crossed outside an auction");

    // D32, from both sides: nobody gets beyond a limit, and nobody is refused who would not.
    const { config } = before.risk; // a ConfigSet changes no reach
    const after = reaches(state);
    for (const [key, value] of after) {
      const [who = "", side] = key.split("/");
      const max = limitsFor(state.risk.config, who as ParticipantId).maxAbsPosition ?? Infinity;
      const was = before.reach.get(key) ?? 0;
      if (value > max) seen.beyondLimit++;
      must(value <= max || value <= was, `${who} was let further beyond the limit on the side "${side}"`);
      if ((before.risk.positions.get(who as ParticipantId) ?? 0) * (side === "Buy" ? -1 : 1) > max && value > was && value < -max) seen.cameBack++;
    }
    const refusal = answered("Rejected");
    if (refusal?.type === "Rejected" && "orderId" in command && command.type !== "Cancel") {
      const old = before.resting.find((x) => x.id === command.orderId);
      const who = command.type === "Amend" ? (old as Seen)?.who : command.participant;
      const side = command.type === "Amend" ? (old as Seen)?.side : command.side;
      const all = command.type === "Amend" ? command.newTotalQty : undefined;
      const qty = command.type !== "Amend" ? command.qty : all !== undefined ? all - (sent.get(command.orderId)?.traded ?? 0) : (command.newQty ?? old?.qty ?? 0); // what would be left
      const price = command.type === "Amend" ? command.newPrice : command.type === "NewMarket" ? undefined : command.price;
      const limits = who === undefined ? {} : limitsFor(config, who);
      if (refusal.reason === "risk: order qty above limit") must((all ?? qty) > (limits.maxOrderQty ?? Infinity), "refused as too large, but it is not");
      must(all === undefined || old === undefined || ["wrong phase", "market halted"].includes(refusal.reason) || qty > 0, "refused, although nothing would have been left that could trade");
      if (refusal.reason === "risk: price outside collar") {
        must(price !== undefined && Math.abs(price - (before.risk.lastTradePrice as number)) > (config.collarTicks as number), "refused because of the collar, but it is inside");
      }
      if (refusal.reason === "risk: position limit") {
        const reach = (before.reach.get(`${who}/${side}`) ?? 0) + qty - (command.type === "Amend" ? (old as Seen).qty : 0);
        must(reach > (limits.maxAbsPosition ?? Infinity), "refused because of the position limit, but it would not break it");
      }
    }
  });
  return seen;
}

describe("seen from the outside", { timeout: 3_600_000 }, () => {
  it.each([
    ["marketMix", (seed: number) => marketMix(seed, EVENTS)],
    ["randomCommands", (seed: number) => randomCommands(seed, EVENTS)],
    ["marketMix with amends that name the whole order", (seed: number) => marketMix(seed, EVENTS, 1, true)],
    ["randomCommands with amends that name the whole order", (seed: number) => randomCommands(seed, EVENTS, true)],
    ["amendMix", (seed: number) => amendMix(seed, EVENTS)],
    ["haltMix", (seed: number) => haltMix(seed, EVENTS)],
    ["haltMix with disabled traders", (seed: number) => haltMix(seed, EVENTS, true)],
    ["randomCommands with halts and mass cancels", (seed: number) => randomCommands(seed, EVENTS, true, true)],
  ] as const)("no lot is lost, nobody is passed over or gets beyond a limit, and every refusal is right: %s", (name, make) => {
    const total = { fills: 0, refused: 0, beyondLimit: 0, cameBack: 0, halted: 0, cancelledTogether: 0, disabled: 0 };
    for (let seed = 1; seed <= LOGS; seed++) {
      try {
        const seen = watch(make(seed));
        for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += seen[k];
      } catch (e) {
        throw new Error(`${name}(${seed}, ${EVENTS}): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // The logs have to reach what is checked, or the checks say nothing.
    expect(total.fills / LOGS).toBeGreaterThan(5);
    expect(total.refused / LOGS).toBeGreaterThan(5);
    const halts = name.startsWith("haltMix") || name.includes("halts");
    if (!halts) expect(total.beyondLimit / LOGS).toBeGreaterThan(name.startsWith("marketMix") ? 1 : 0);
    expect(total.halted / LOGS).toBeGreaterThan(halts ? 10 : -1);
    expect(total.disabled / LOGS).toBeGreaterThan(name.includes("disabled") ? 20 : -1);
    expect(total.cancelledTogether / LOGS).toBeGreaterThan(halts ? 1 : -1);
    if (name.startsWith("marketMix")) expect(total.cameBack / LOGS).toBeGreaterThan(0.1);
  });
});
