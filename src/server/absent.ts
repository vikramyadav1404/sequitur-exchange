// WHOEVER IS GONE (D94). A trader can ask for it that all of his orders are cancelled when nothing was heard from him for so many seconds: his program
// has crashed, or his line is dead, and he can't do it himself any more. It is off until he asks for it.
//
// Every request with his token is a sign of life. When the time is over the server sends what he would have sent himself, a `CancelAll` with a ref that
// says why, and that goes the way of every command: into the log, through the engine, in a cluster to two disks. So it can do nothing that he could
// not do, and everybody who replays the log sees it.
//
// Who has asked for it is in `names.key` (src/server/names.ts), so a restart does not forget it, and in a cluster every machine knows it. Only the
// leader counts the seconds. The others tell it whom they have heard. Whoever begins to count gives everybody his whole time again.

import type { ParticipantId } from "../domain/types.js";
import type { Answer, Market } from "./market.js";

/** In seconds. A page asks for news at least every 25 seconds, so a program that does no more than that needs more than the least. */
export const LEAST_S = 10;
export const MOST_S = 600;
/** So a number is refused that is neither 0 (off) nor in between. */
export const isTime = (x: unknown): x is number => Number.isInteger(x) && (x === 0 || ((x as number) >= LEAST_S && (x as number) <= MOST_S));

/** How often somebody has to call `tick`. */
export const TICK_MS = 1_000;
/** If this program itself stood still, for example because the computer was asleep, it could hear nobody. That time does not count. */
const MOST_COUNTED_MS = 2 * TICK_MS;

/** On three machines the leader waits so much longer, because it hears a little later whom the others have heard. */
export const TOLD_LATE_MS = 2 * TICK_MS;

/** What it needs from the market. */
export type Traders = Pick<Market, "timers" | "canCancelNow">;
export type Send = (who: ParticipantId, command: object) => Promise<Answer<number>>;
export type AbsentOptions = {
  /** The orders of somebody were cancelled, with the event in which that was. */
  readonly onCancelled?: ((who: ParticipantId, seq: number) => void) | undefined;
  /** How much later than asked for they are cancelled, in ms. */
  readonly later?: number;
  /** For tests. It must never go back, so it is not the time of day: somebody may set that. */
  readonly now?: () => number;
};

export class Absent {
  /** The time in which this program could hear somebody, in ms. */
  private time = 0;
  private last: number;
  /** When somebody was heard. Only for those who have asked for it. */
  private readonly at = new Map<ParticipantId, number>();
  private readonly news = new Map<ParticipantId, number>(); // the ones that the leader does not know of yet
  private readonly busy = new Set<ParticipantId>();
  private readonly now: () => number;
  private counts = false;
  private telling = false;

  constructor(
    private readonly market: Traders,
    private readonly o: AbsentOptions = {},
  ) {
    this.now = o.now ?? (() => performance.now());
    this.last = this.now();
  }

  /** A request of this trader has come, now or so many ms ago. */
  heard(who: ParticipantId, ago = 0): void {
    if (!this.market.timers().has(who)) return;
    this.move();
    for (const map of [this.at, this.news]) map.set(who, Math.max(map.get(who) ?? 0, this.time - ago));
  }

  /** To be called every TICK_MS. `isInCharge`: is this the one that counts? */
  tick(isInCharge: boolean, send: Send): void {
    this.move();
    if (!isInCharge) {
      this.counts = false;
      return;
    }
    if (!this.counts) this.at.clear(); // it has not heard what the one before it has heard
    this.counts = true;
    const timers = this.market.timers();
    for (const who of this.at.keys()) if (!timers.has(who)) this.at.delete(who);
    for (const [who, seconds] of timers) {
      const heard = this.at.get(who);
      if (heard === undefined) this.at.set(who, this.time);
      else if (this.time - heard >= seconds * 1_000 + (this.o.later ?? 0) && !this.busy.has(who) && this.market.canCancelNow(who)) this.cancel(who, send);
    }
  }

  /** If it does not get through, the next tick tries again, as long as he has an open order. */
  private cancel(who: ParticipantId, send: Send): void {
    this.busy.add(who);
    send(who, { type: "CancelAll", ref: `disconnected-${Math.random().toString(36).slice(2, 10)}` })
      .then((a) => void (a.ok && this.o.onCancelled?.(who, a.value)))
      .catch(() => {})
      .finally(() => this.busy.delete(who));
  }

  /** On a machine that is not in charge: tell the leader who was heard, and how long ago. What does not get there is told again. */
  async tell(ask: (heard: readonly (readonly [ParticipantId, number])[]) => Promise<unknown>): Promise<void> {
    if (this.telling || this.news.size === 0) return;
    this.move();
    this.telling = true;
    const list = [...this.news];
    try {
      await ask(list.map(([who, at]) => [who, this.time - at]));
      for (const [who, at] of list) if (this.news.get(who) === at) this.news.delete(who);
    } catch {
      // the next tick is another chance
    } finally {
      this.telling = false;
    }
  }

  private move(): void {
    const now = this.now();
    this.time += Math.min(MOST_COUNTED_MS, now - this.last);
    this.last = now;
  }
}
