// WHAT EVERYBODY MAY SEE (D96): prices, quantities and trades, for whoever has no name on this server. The log says much more: which orders come from the same
// trader, which were refused, and when he has changed his mind. So this is not made from the log by leaving something out, but put together from the few
// things that are public, and there is a list of them: PublicData in src/server/protocol.ts.
//
// It is made anew a few times a second at most, and only if something public has changed. So nobody can see here that there was an event of which he may not know,
// all who ask at the same time get the same object, and many of them cost no more than one.

import { randomBytes } from "node:crypto";
import { phaseName } from "../auction/phase.js";
import { indicative, type EngineState } from "../engine/engine.js";
import { commandSide, fillAggressor } from "../domain/aggressor.js";
import type { Output, Price, SequencedEvent, Side } from "../domain/types.js";
import type { PublicData, PublicTrade } from "./protocol.js";

export const EVERY_MS = 250;
/** So many prices of each side, from the best one on, and so many trades, the newest one at the end. */
export const MOST_LEVELS = 20;
export const MOST_TRADES = 50;

export class PublicFeed {
  private readonly trades: PublicTrade[] = [];
  private data: Omit<PublicData, "at">;
  private latest: PublicData;
  /** Another process has another one, so that nobody waits for news of a market that was started again. */
  private readonly start = randomBytes(4).toString("hex");
  private n = 0;
  private madeAt = -Infinity;
  private timer: NodeJS.Timeout | undefined;
  private readonly waiting = new Set<() => void>();

  constructor(
    private readonly state: () => EngineState,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.data = this.look();
    this.latest = { at: `${this.start}-0`, ...this.data };
  }

  /** To be called for every event when it counts. */
  event(event: SequencedEvent, outputs: readonly Output[]): void {
    const side = commandSide(event.command, outputs);
    for (const o of outputs) if (o.type === "Fill") this.trades.push({ ts: event.ts, price: o.price, qty: o.qty, side: fillAggressor(o, side, event.command.type) });
    this.trades.splice(0, this.trades.length - MOST_TRADES);
    this.timer ??= setTimeout(() => this.make(), Math.max(0, this.madeAt + EVERY_MS - this.now())).unref();
  }

  read(): PublicData {
    return this.latest;
  }
  /** Resolves when `read` gives something else than what was `at`, or when `signal` is aborted. */
  async news(at: string, signal: AbortSignal): Promise<void> {
    if (at !== this.latest.at || signal.aborted) return;
    await new Promise<void>((done) => {
      const wake = () => (this.waiting.delete(wake), signal.removeEventListener("abort", wake), done());
      this.waiting.add(wake);
      signal.addEventListener("abort", wake);
    });
  }
  /** How many wait for news. */
  watchers(): number {
    return this.waiting.size;
  }
  close(): void {
    clearTimeout(this.timer);
  }

  private make(): void {
    this.timer = undefined;
    this.madeAt = this.now();
    const data = this.look();
    if (JSON.stringify(data) === JSON.stringify(this.data)) return;
    this.data = data;
    this.latest = { at: `${this.start}-${++this.n}`, ...data };
    for (const wake of [...this.waiting]) wake();
  }

  private look(): Omit<PublicData, "at"> {
    const state = this.state();
    const levels = (side: Side): (readonly [Price, number])[] => state.book.totals(side, MOST_LEVELS);
    const auction = indicative(state);
    return {
      phase: phaseName(state.phase),
      halted: state.haltedAt > 0,
      lastPrice: state.risk.lastTradePrice ?? null,
      bids: levels("Buy"),
      asks: levels("Sell"),
      ...(auction === undefined ? {} : { auction: { price: auction.price, volume: auction.volume } }),
      trades: [...this.trades],
    };
  }
}
