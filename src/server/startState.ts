// A STATE TO BEGIN WITH (D81): what a page needs to join a market without going through every event since the first one. It is the engine's
// state after one event, with the place of that event in the log, so the page asks for the log from there on (src/server/replica.ts).
//
// All of the state hash is in it, so the page can compute the hash itself and compare it, now and after later events. Of the orders
// that are finished only the numbers are there, as ranges, and not whose they were: the page never needs that, and it would be most of
// the text. JSON:
//   {"v":1,"after":N,"crc":"<of event N>","hash":"<state hash>","ids":[gap,count,gap,count,...],"names":[...],
//    "Buy":[[price,id,qty,owner,filled,postOnly],...],"Sell":[...],"risk":...,"phase":...,"filledCounts":true,"halted":N,
//    "disabled":[[participant,N],...]}
// `ids`: so many numbers are not used, then so many are, and so on, from 1 on. `owner` is a place in `names`. Orders come best price first and
// oldest first. `risk` and `phase` are as in the state hash. `filledCounts` is only there if `filled` is in the state hash (D87),
// `halted` if the market is halted since event N (D88), and `disabled` if somebody is disabled since event N (D92).

import { canonicalPhase, phaseFromCanonical } from "../auction/phase.js";
import { OrderBook } from "../book/orderBook.js";
import { err, ok, type OrderId, type ParticipantId, type Price, type Result, type SeqNo, type Side } from "../domain/types.js";
import { isHalted, NOT_HALTED, type EngineState } from "../engine/engine.js";
import { canonicalDisabled, stateHash } from "../replay/replay.js";
import { canonicalRisk, riskFromCanonical } from "../risk/riskGate.js";
import type { Cursor } from "./protocol.js";

type Order = [price: Price, id: OrderId, qty: number, owner: number, filled: number, postOnly: 0 | 1];
export type StateReply = {
  readonly v: 1;
  readonly after: number;
  readonly crc: string;
  readonly hash: string;
  readonly ids: readonly number[];
  readonly names: readonly ParticipantId[];
  readonly Buy: readonly Order[];
  readonly Sell: readonly Order[];
  readonly risk: unknown;
  readonly phase: unknown;
  readonly filledCounts?: true;
  readonly halted?: SeqNo;
  readonly disabled?: readonly [ParticipantId, SeqNo][];
};

/** Stands for the owner of an order that is finished. No trader can have this name. */
export const NOT_TOLD = "" as ParticipantId;
const SIDES = ["Buy", "Sell"] as const;

/** `hash` is the state hash of `state`, and `crc` the checksum of its last event. */
export function encodeState(state: EngineState, crc: string, hash: string): StateReply {
  const ids: number[] = [];
  let next = 1;
  state.book.eachRange((from, count) => {
    ids.push(from - next, count);
    next = from + count;
  });
  const names: ParticipantId[] = [];
  const places = new Map<ParticipantId, number>();
  const placeOf = (who: ParticipantId): number => {
    let place = places.get(who);
    if (place === undefined) places.set(who, (place = names.push(who) - 1));
    return place;
  };
  const orders = (side: Side): Order[] => {
    const list: Order[] = [];
    state.book.eachOrder(side, (price, o, filled) => list.push([price, o.orderId, o.qty, placeOf(o.participant), filled, o.postOnly === true ? 1 : 0]));
    return list;
  };
  const [Buy, Sell] = [orders("Buy"), orders("Sell")];
  return { v: 1, after: state.lastSeq, crc, hash, ids, names, Buy, Sell, risk: canonicalRisk(state.risk), phase: canonicalPhase(state.phase), ...(state.filledCounts === true ? { filledCounts: true } : {}), ...(isHalted(state) ? { halted: state.haltedAt } : {}), ...(state.disabled.size > 0 ? { disabled: canonicalDisabled(state.disabled) } : {}) };
}

/** Build the state, and compute its hash. An error if it is not the one that the server says, or if this is no such text. */
export function decodeState(raw: unknown): Result<{ readonly state: EngineState; readonly cursor: Cursor }> {
  try {
    const r = raw as StateReply;
    if (r.v !== 1) return err("the server's state has another format than this page knows");
    const phase = phaseFromCanonical(r.phase);
    // First whose the orders are that can still trade, and then all numbers around them.
    const owners = new Map<number, ParticipantId>();
    for (const side of SIDES) for (const [, id, , owner] of r[side]) owners.set(id, r.names[owner] as ParticipantId);
    if (phase.kind === "ClosingAuction") for (const o of phase.atAuction) owners.set(o.orderId, o.participant);
    const known = [...owners].sort(([a], [b]) => a - b);
    const book = new OrderBook();
    let next = 1;
    let k = 0;
    for (let i = 0; i + 1 < r.ids.length; i += 2) {
      const end = next + (r.ids[i] as number) + (r.ids[i + 1] as number);
      let from = next + (r.ids[i] as number);
      for (; k < known.length && (known[k] as [number, ParticipantId])[0] < end; k++) {
        const [id, who] = known[k] as [number, ParticipantId];
        book.reserveRange(from as OrderId, id - from, NOT_TOLD);
        book.reserveRange(id as OrderId, 1, who);
        from = id + 1;
      }
      book.reserveRange(from as OrderId, end - from, NOT_TOLD);
      next = end;
    }
    for (const side of SIDES) {
      for (const [price, orderId, qty, owner, filled, postOnly] of r[side]) book.restoreOrder(side, price, { orderId, qty, participant: r.names[owner] as ParticipantId, postOnly: postOnly === 1 }, filled);
    }
    const state: EngineState = { book, lastSeq: r.after as SeqNo, risk: riskFromCanonical(r.risk), phase, filledCounts: r.filledCounts === true, haltedAt: r.halted ?? NOT_HALTED, disabled: new Map(r.disabled) };
    if (stateHash(state) !== r.hash) return err("the server's state does not have the hash that the server says");
    return ok({ state, cursor: { after: r.after, crc: r.crc } });
  } catch (e) {
    return err(`the server's state can't be read: ${e instanceof Error ? e.message : String(e)}`);
  }
}
