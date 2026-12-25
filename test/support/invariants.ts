// Invariants checked on the REAL book after every command in the property tests.

import type { OrderBook } from "../../src/book/orderBook.js";
import type { BookSnapshot } from "../../src/domain/book.js";
import type { Command, OrderId, Output, ParticipantId } from "../../src/domain/types.js";

/** Where an order sits in the book: side, price, index in its level's queue, remaining qty. */
type Place = { readonly side: "bids" | "asks"; readonly price: number; readonly index: number; readonly qty: number; readonly last: boolean };

function places(snap: BookSnapshot): Map<OrderId, Place> {
  const m = new Map<OrderId, Place>();
  for (const side of ["bids", "asks"] as const) {
    for (const l of snap[side]) l.orders.forEach((o, i) => m.set(o.orderId, { side, price: l.price, index: i, qty: o.qty, last: i === l.orders.length - 1 }));
  }
  return m;
}

/**
 * Tracks, per accepted order: submitted qty, amend changes, filled, cancelled and reduced qty,
 * who sent it, and its arrival number (for FIFO).
 */
export class Ledger {
  private readonly submitted = new Map<OrderId, number>();
  private readonly amendDelta = new Map<OrderId, number>(); // sum of (new qty - qty before) over successful amends
  private readonly filled = new Map<OrderId, number>();
  private readonly cancelled = new Map<OrderId, number>();
  private readonly reduced = new Map<OrderId, number>(); // DecrementAndCancel reductions
  private readonly arrival = new Map<OrderId, number>(); // bigger = arrived later (re-set when an amend loses priority)
  private step = 0;
  private readonly neverRests = new Set<OrderId>(); // market + IOC ids
  private readonly creator = new Map<OrderId, ParticipantId>(); // participant of the command that created the order
  private readonly postOnlyIds = new Set<OrderId>(); // accepted post-only orders
  /**
   * How large each order is as a whole, as its sender knows it: the quantity that it was sent with, or the one that the last amend named (D87).
   * An older amend (D29) names what should be left, so that is added to what was filled. DecrementAndCancel makes the order itself smaller.
   */
  private readonly whole = new Map<OrderId, number>();

  record(cmd: Command, outputs: readonly Output[], before: BookSnapshot): void {
    this.step++;
    if (cmd.type !== "Cancel" && cmd.type !== "Amend" && outputs[0]?.type === "Accepted") {
      this.submitted.set(cmd.orderId, cmd.qty);
      this.whole.set(cmd.orderId, cmd.qty);
      this.arrival.set(cmd.orderId, this.step);
      this.creator.set(cmd.orderId, cmd.participant);
      if (cmd.type === "NewLimit" && cmd.postOnly === true) this.postOnlyIds.add(cmd.orderId);
      if (cmd.type !== "NewLimit") this.neverRests.add(cmd.orderId);
    }
    if (cmd.type === "Amend" && outputs[0]?.type === "Amended") {
      const now = cmd.newTotalQty ?? (cmd.newQty === undefined ? undefined : (this.filled.get(cmd.orderId) ?? 0) + cmd.newQty);
      if (now !== undefined) this.whole.set(cmd.orderId, now);
    }
    for (const o of outputs) {
      if (o.type === "Fill") {
        add(this.filled, o.makerId, o.qty);
        add(this.filled, o.takerId, o.qty);
      } else if (o.type === "Cancelled") {
        add(this.cancelled, o.orderId, o.remainingQty);
      } else if (o.type === "Reduced") {
        add(this.reduced, o.orderId, o.by);
        add(this.whole, o.orderId, -o.by);
      } else if (o.type === "Amended") {
        const was = places(before).get(o.orderId);
        add(this.amendDelta, o.orderId, o.qty - (was?.qty ?? 0));
        if (!(was !== undefined && was.price === o.price && o.qty <= was.qty)) this.arrival.set(o.orderId, this.step);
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
    // --- no Fill has maker and taker of the same participant ---
    for (const f of fills) {
      if (this.creator.get(f.makerId) === this.creator.get(f.takerId)) {
        problems.push(`self-trade: #${f.makerId} and #${f.takerId} both belong to ${this.creator.get(f.takerId) ?? "?"}`);
      }
    }
    const amended = outputs[0]?.type === "Amended" ? outputs[0] : undefined;
    // --- an amend by the whole quantity: what is left is the rest of it, and if there is no rest, the order ends (D87) ---
    if (cmd.type === "Amend" && cmd.newTotalQty !== undefined && places(before).has(cmd.orderId)) {
      const taken = fills.reduce((sum, f) => sum + (f.takerId === cmd.orderId ? f.qty : 0), 0);
      const filled = (this.filled.get(cmd.orderId) ?? 0) - taken; // before this amend
      const ended = outputs[0]?.type === "Cancelled" && outputs[0].byAmend === true;
      if (ended !== cmd.newTotalQty <= filled) problems.push(`amend of #${cmd.orderId} to ${cmd.newTotalQty} in all, with ${filled} filled, ${ended ? "ended" : "did not end"} the order`);
      if (ended && (outputs.length !== 1 || places(after).has(cmd.orderId))) problems.push(`#${cmd.orderId} was ended by its amend, but something else happened as well`);
      if (amended !== undefined && (amended.filled !== filled || amended.filled + amended.qty !== cmd.newTotalQty)) {
        problems.push(`amend of #${cmd.orderId} to ${cmd.newTotalQty} in all says ${amended.filled} filled and ${amended.qty} left, but ${filled} were filled`);
      }
    }
    if (cmd.type === "Amend" && amended !== undefined) {
      const was = places(before).get(cmd.orderId);
      const now = places(after).get(cmd.orderId);
      // --- an amend that keeps the price and does not add qty keeps the exact queue place ---
      if (was !== undefined && amended.price === was.price && amended.qty <= was.qty) {
        if (now === undefined || now.side !== was.side || now.price !== was.price || now.index !== was.index || now.qty !== amended.qty) {
          problems.push(`amend of #${cmd.orderId} should keep place ${was.side} ${was.price} #${was.index} qty ${amended.qty}, now ${JSON.stringify(now)}`);
        }
      } else if (now !== undefined && !now.last) {
        // --- an amend that loses priority rests at the tail of its level ---
        problems.push(`amend of #${cmd.orderId} lost priority but is not last in its level`);
      }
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
        // --- FIFO: orders in a level are in arrival order (an amend that loses priority arrives again) ---
        for (let i = 1; i < l.orders.length; i++) {
          const a = this.arrival.get(l.orders[i - 1]?.orderId as OrderId) ?? 0;
          const b = this.arrival.get(l.orders[i]?.orderId as OrderId) ?? 0;
          if (a >= b) problems.push(`FIFO broken at ${sideName} ${l.price}: ${l.orders.map((o) => o.orderId).join(",")}`);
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
    // submitted + amend changes = filled + resting + cancelled (incl. self-match) + reduced (DecrementAndCancel)
    for (const [id, sub] of this.submitted) {
      const total = sub + (this.amendDelta.get(id) ?? 0);
      const f = this.filled.get(id) ?? 0;
      const r = resting.get(id) ?? 0;
      const c = this.cancelled.get(id) ?? 0;
      const d = this.reduced.get(id) ?? 0;
      if (total !== f + r + c + d) {
        problems.push(`qty not conserved for #${id}: submitted ${sub} + amended ${total - sub} != filled ${f} + resting ${r} + cancelled ${c} + reduced ${d}`);
      }
    }

    // --- the whole order = filled + left, and nobody ever gets more than the whole order (D87) ---
    for (const [id, whole] of this.whole) {
      const filled = this.filled.get(id) ?? 0;
      const left = resting.get(id);
      if (left !== undefined && filled + left !== whole) problems.push(`#${id} is ${whole} lots as a whole, but ${filled} are filled and ${left} left`);
      if (filled > whole) problems.push(`#${id} has traded ${filled} lots, more than the ${whole} that its sender wants`);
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
      // --- level index: its best level is the first one walked and its size counts every level ---
      if (s.indexBest !== s.prices[s.prices.length - 1]) problems.push(`${sideName}: index best ${s.indexBest} but best walked level ${s.prices[s.prices.length - 1]}`);
      if (s.indexSize !== s.prices.length) problems.push(`${sideName}: index size ${s.indexSize} but ${s.prices.length} levels walked`);
      for (const l of s.levels) {
        if (!s.prices.includes(l.price)) problems.push(`${sideName} level ${l.price} missing from prices`);
        if (l.forward.length === 0) problems.push(`${sideName} empty level ${l.price} in map`);
        const sum = l.forward.reduce((acc, o) => acc + o.remaining, 0);
        if (sum !== l.totalQty) problems.push(`${sideName} ${l.price}: totalQty ${l.totalQty} != sum ${sum}`);
        if (l.forward.some((o) => o.remaining <= 0)) problems.push(`${sideName} ${l.price}: node with qty <= 0`);
        // --- a resting order is PartiallyFilled exactly when it has traded, else Resting ---
        for (const o of l.forward) {
          const traded = this.filled.get(o.orderId) ?? 0;
          const want = traded > 0 ? "PartiallyFilled" : "Resting";
          if (o.kind !== want) problems.push(`#${o.orderId} is ${o.kind} but should be ${want}`);
          if (o.filled !== traded) problems.push(`#${o.orderId} counts ${o.filled} filled but traded ${traded}`);
        }
        const back = [...l.backward].reverse().join(",");
        if (back !== l.forward.map((o) => o.orderId).join(",")) problems.push(`${sideName} ${l.price}: prev/next links disagree`);
      }
    }

    // --- everybody has a list of his resting orders, and at each price they are in it as they are in the queue (D89) ---
    problems.push(...listProblems(book));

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

/**
 * What is wrong with the lists of everybody's resting orders, if they are compared with the whole book (empty = all good). This needs nothing but
 * the book, so it also works for one that an engine has made, or that was read again or copied.
 */
export function listProblems(book: OrderBook): string[] {
  const problems: string[] = [];
  const snap = book.snapshot();
  const internals = book.internals();
  const resting = new Set([...snap.bids, ...snap.asks].flatMap((l) => l.orders.map((o) => o.orderId)));
  const listed = new Map(internals.byOwner.map((l) => [l.who, l.forward]));
  for (const l of internals.byOwner) {
    if (l.forward.length === 0) problems.push(`${l.who} has an empty list`);
    if ([...l.backward].reverse().join(",") !== l.forward.join(",")) problems.push(`the list of ${l.who} is another one from behind`);
  }
  if (internals.byOwner.reduce((n, l) => n + l.forward.length, 0) !== resting.size) problems.push(`${resting.size} orders rest, but the lists have another number`);
  for (const l of [...snap.bids, ...snap.asks]) {
    for (const who of new Set(l.orders.map((o) => o.participant))) {
      const queue = l.orders.filter((o) => o.participant === who).map((o) => o.orderId);
      const list = (listed.get(who) ?? []).filter((id) => queue.includes(id));
      if (list.join(",") !== queue.join(",")) problems.push(`at ${l.price} the queue has ${queue.join(",")} of ${who}, and his list ${list.join(",")}`);
    }
  }
  return problems;
}

function add(m: Map<OrderId, number>, id: OrderId, n: number): void {
  m.set(id, (m.get(id) ?? 0) + n);
}
