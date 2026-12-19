// Invariants checked on the REAL book after every command in the property tests.

import type { OrderBook } from "../../src/book/orderBook.js";
import type { BookSnapshot } from "../../src/domain/book.js";
import type { Command, OrderId, Output, ParticipantId } from "../../src/domain/types.js";

/** Tracks, per accepted order: submitted qty, filled qty, cancelled qty, and its kind. */
export class Ledger {
  private readonly submitted = new Map<OrderId, number>();
  private readonly filled = new Map<OrderId, number>();
  private readonly cancelled = new Map<OrderId, number>();
  private readonly neverRests = new Set<OrderId>(); // market + IOC ids
  private readonly creator = new Map<OrderId, ParticipantId>(); // participant of the command that created the order
  private readonly postOnlyIds = new Set<OrderId>(); // accepted post-only orders

  record(cmd: Command, outputs: readonly Output[]): void {
    if (cmd.type !== "Cancel" && outputs[0]?.type === "Accepted") {
      this.submitted.set(cmd.orderId, cmd.qty);
      this.creator.set(cmd.orderId, cmd.participant);
      if (cmd.type === "NewLimit" && cmd.postOnly === true) this.postOnlyIds.add(cmd.orderId);
      if (cmd.type !== "NewLimit") this.neverRests.add(cmd.orderId);
    }
    for (const o of outputs) {
      if (o.type === "Fill") {
        add(this.filled, o.makerId, o.qty);
        add(this.filled, o.takerId, o.qty);
      } else if (o.type === "Cancelled") {
        add(this.cancelled, o.orderId, o.remainingQty);
      }
    }
  }

  /** Invariants about one command: needs the book snapshot before and after it. */
  checkStep(cmd: Command, outputs: readonly Output[], before: BookSnapshot, after: BookSnapshot): string[] {
    const problems: string[] = [];
    const fills = outputs.filter((o) => o.type === "Fill");
    // --- a FOK fills exactly its qty, or nothing and leaves the book identical ---
    if (cmd.type === "NewFOK" && outputs[0]?.type === "Accepted") {
      const filled = fills.reduce((sum, f) => sum + f.qty, 0);
      if (filled !== 0 && filled !== cmd.qty) problems.push(`FOK #${cmd.orderId} filled ${filled} of ${cmd.qty}`);
      if (filled === 0 && JSON.stringify(before) !== JSON.stringify(after)) problems.push(`FOK #${cmd.orderId} filled nothing but changed the book`);
    }
    // --- a post-only order never appears as a taker in a Fill ---
    for (const f of fills) {
      if (this.postOnlyIds.has(f.takerId)) problems.push(`post-only order #${f.takerId} was a taker`);
    }
    return problems;
  }

  /** Returns a list of violated invariants (empty = all good). */
  check(book: OrderBook): string[] {
    const problems: string[] = [];
    const snap = book.snapshot();
    const resting = new Map<OrderId, number>();

    // --- not crossed ---
    const bestBid = snap.bids[0]?.price;
    const bestAsk = snap.asks[0]?.price;
    if (bestBid !== undefined && bestAsk !== undefined && !(bestBid < bestAsk)) {
      problems.push(`crossed book: best bid ${bestBid} >= best ask ${bestAsk}`);
    }

    for (const [sideName, levels] of [["bids", snap.bids], ["asks", snap.asks]] as const) {
      for (const l of levels) {
        // --- no empty levels ---
        if (l.orders.length === 0) problems.push(`empty level ${sideName} ${l.price}`);
        // --- FIFO: the generator issues increasing ids, so arrival order = increasing id ---
        for (let i = 1; i < l.orders.length; i++) {
          if ((l.orders[i - 1]?.orderId ?? 0) >= (l.orders[i]?.orderId ?? 0)) {
            problems.push(`FIFO broken at ${sideName} ${l.price}: ${l.orders.map((o) => o.orderId).join(",")}`);
          }
        }
        for (const o of l.orders) {
          if (resting.has(o.orderId)) problems.push(`order #${o.orderId} appears twice in the book`);
          resting.set(o.orderId, o.qty);
          // --- market / IOC never rest ---
          if (this.neverRests.has(o.orderId)) problems.push(`market/IOC order #${o.orderId} is resting`);
          // --- a resting order keeps the participant of the command that created it ---
          if (o.participant !== this.creator.get(o.orderId)) {
            problems.push(`order #${o.orderId} rests as ${o.participant} but was sent by ${this.creator.get(o.orderId) ?? "nobody"}`);
          }
        }
      }
    }

    // --- quantity conservation per order ---
    for (const [id, sub] of this.submitted) {
      const f = this.filled.get(id) ?? 0;
      const r = resting.get(id) ?? 0;
      const c = this.cancelled.get(id) ?? 0;
      if (sub !== f + r + c) problems.push(`qty not conserved for #${id}: submitted ${sub} != filled ${f} + resting ${r} + cancelled ${c}`);
    }

    // --- internal structure ---
    const internals = book.internals();
    for (const sideName of ["Buy", "Sell"] as const) {
      const s = internals.sides[sideName];
      for (let i = 1; i < s.prices.length; i++) {
        const a = s.prices[i - 1] as number;
        const b = s.prices[i] as number;
        const ok = sideName === "Buy" ? a < b : a > b; // best price last, strictly sorted
        if (!ok) problems.push(`${sideName} prices not sorted best-last: ${s.prices.join(",")}`);
      }
      if (s.levels.length !== s.prices.length) problems.push(`${sideName}: ${s.levels.length} levels but ${s.prices.length} prices`);
      for (const l of s.levels) {
        if (!s.prices.includes(l.price)) problems.push(`${sideName} level ${l.price} missing from prices`);
        if (l.forward.length === 0) problems.push(`${sideName} empty level ${l.price} in map`);
        const sum = l.forward.reduce((acc, o) => acc + o.remaining, 0);
        if (sum !== l.totalQty) problems.push(`${sideName} ${l.price}: totalQty ${l.totalQty} != sum ${sum}`);
        if (l.forward.some((o) => o.remaining <= 0)) problems.push(`${sideName} ${l.price}: node with qty <= 0`);
        const back = [...l.backward].reverse().join(",");
        if (back !== l.forward.map((o) => o.orderId).join(",")) problems.push(`${sideName} ${l.price}: prev/next links disagree`);
      }
    }

    // --- every id in the map points to a live, linked order, and vice versa ---
    const mapIds = new Set(internals.byId.map((e) => e.orderId));
    for (const e of internals.byId) {
      if (!e.linked) problems.push(`id map entry #${e.orderId} points to a level that is not in the book`);
      if (!resting.has(e.orderId)) problems.push(`id map has #${e.orderId} but it is not resting`);
    }
    for (const id of resting.keys()) if (!mapIds.has(id)) problems.push(`resting order #${id} missing from id map`);

    return problems;
  }
}

function add(m: Map<OrderId, number>, id: OrderId, n: number): void {
  m.set(id, (m.get(id) ?? 0) + n);
}
