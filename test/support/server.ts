// A shared market (D58) on the in-memory file system, with a clock that only moves when a test moves it.

import { Market } from "../../src/server/market.js";
import { MemoryFileSystem, type FileSystem } from "../../src/storage/fs.js";
import type { Command, ParticipantId } from "../../src/domain/types.js";

export class ManualClock {
  constructor(public ms = 1_000_000) {}
  now(): number {
    return this.ms;
  }
}

export const DIR = "live";

export function openMarket(fs: FileSystem = new MemoryFileSystem(), clock = new ManualClock(), key = "key"): Market {
  return Market.open({ fs, dir: DIR, clock, makeKey: () => key });
}

/** Take a name; returns the participant and the token. */
export function join(market: Market, name: string): { who: ParticipantId; token: string } {
  const r = market.join(name, undefined);
  if (!r.ok) throw new Error(r.error);
  return { who: r.value.participant as ParticipantId, token: r.value.token };
}

/** A command as its trader would send it. `ids` maps the order ids of the generator to the ones of the server. */
export function bodyOf(c: Command, ids: ReadonlyMap<number, number>): object {
  if (c.type === "Amend" && c.newQty !== undefined) {
    const { newQty, ...rest } = c;
    return { ...rest, orderId: ids.get(c.orderId) ?? 0, newTotalQty: newQty }; // nobody can send what is in older logs (D87)
  }
  if (c.type === "Cancel" || c.type === "Amend") return { ...c, orderId: ids.get(c.orderId) ?? 0 };
  const { orderId: _id, participant: _who, ...rest } = c;
  return rest;
}

export const buy = (price: number, qty: number, more: object = {}) => ({ type: "NewLimit", side: "Buy", price, qty, ...more });
export const sell = (price: number, qty: number, more: object = {}) => ({ type: "NewLimit", side: "Sell", price, qty, ...more });
