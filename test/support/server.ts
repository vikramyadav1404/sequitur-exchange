// A shared market (D58) on the in-memory file system, with a clock that only moves when a test moves it.

import type { Server, Socket } from "node:net";
import { expect } from "vitest";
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

/** For a client who waits for news. A test does not wait for the end of this: whoever is not told in time is not told at all. */
export const AN_HOUR = 3_600_000;

export function openMarket(fs: FileSystem = new MemoryFileSystem(), clock = new ManualClock(), key = "key"): Market {
  return Market.open({ fs, dir: DIR, clock, makeKey: () => key });
}

/** Take a name; returns the participant and the token. */
export function join(market: Market, name: string): { who: ParticipantId; token: string } {
  const r = market.join(name, undefined);
  if (!r.ok) throw new Error(r.error);
  return { who: r.value.participant as ParticipantId, token: r.value.token };
}

/**
 * Everything that can happen now without waiting for anybody has happened: so many turns of the event loop are over. That is no time, so it is the same on a slow and on
 * a fast computer.
 */
export async function turns(n = 10): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((done) => setImmediate(done));
}

/**
 * Resolves when the server has read so many bytes from this client and has had its turn. What a client has sent is on its way for a moment, and on a busy computer for a
 * long one: whoever goes on too early does not try what he wants to try.
 */
export function readsOf(server: Server): (client: Socket, bytes: number) => Promise<void> {
  const ends: Socket[] = [];
  server.on("connection", (socket) => ends.push(socket));
  return async (client, bytes) => {
    await expect.poll(() => ends.filter((s) => s.remotePort === client.localPort).at(-1)?.bytesRead).toBe(bytes);
    await turns();
  };
}

/** What stands in the log for whoever has this name (D91). */
export function inLog(market: Market, name: string): ParticipantId {
  return market.pseudonyms().find((p) => p.name === name)?.participant ?? (name as ParticipantId);
}
/** The name of whoever has this token. */
export function nameBy(market: Market, token: string | undefined): string | undefined {
  const who = market.who(token);
  return market.pseudonyms().find((p) => p.participant === who)?.name ?? who;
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
