// REBUILD A REAL BOOK FROM LOBSTER FILES (D52, D53): every message becomes L3 messages for the project's own
// L3Client, and after every row the client's best levels must equal the orderbook file's.
//
// A file shows only the best `depth` levels and starts in the middle of the day, so some quantity in the
// published book has no order that we ever saw. That quantity is kept as one "unknown order" per level:
// - the first orderbook row is the starting book, all of it unknown (message 1 is already in it);
// - a level that comes into view from below the published depth is taken from the orderbook row;
// - a message about an order id that we never saw takes its size off the unknown order of its level;
// - a level that drops out of view is forgotten, because the file no longer reports what happens there.
// Everything else has to come out right by itself. A message that can't be applied is counted with its
// reason and skipped; nothing is guessed, so the comparison then shows the difference.

import { assertNever, orderId, qty, seqNo, type OrderId, type Price, type Qty, type Result, type SeqNo, type Side } from "../domain/types.js";
import type { L2Book } from "../marketdata/feed.js";
import { L3Client, type L3Message } from "../marketdata/l3.js";
import type { EngineCheck } from "./lobsterEngine.js";
import { FIRST_RESERVED_ID, parseMessage, parsePublishedBook, type LobsterMessage, type PublishedBook } from "./lobster.js";

export type SkipReason =
  | "first row: already in the starting book"
  | "hidden execution: never in the visible book"
  | "cross trade: not a change of the visible book"
  | "trading halt message: no change of the book"
  | "unreadable row"
  | "new order with an id that is already in the book"
  | "price or side differs from the order in the book"
  | "size does not fit what is left of the order"
  | "unknown order at a level that is not in the book"
  | "unknown order: size does not fit the unknown part of its level";

export type RebuildReport = {
  readonly rows: number; // compared rows
  readonly applied: number;
  readonly unknown: number; // applied rows about an order from before the file (or from below its depth)
  readonly revealed: number; // levels taken from the orderbook file when they came into view
  readonly skipped: ReadonlyMap<SkipReason, number>;
  readonly problems: readonly string[]; // unreadable rows, with file and line number
  readonly mismatch: string | undefined; // the first difference; the rebuild stops there
  readonly book: L2Book; // the rebuilt book at the end
};

type TakesOff = Extract<LobsterMessage, { type: "PartialCancel" | "Delete" | "Execution" }>;

const SIDES = ["Buy", "Sell"] as const;
const levelsOf = <T>(book: { readonly bids: T; readonly asks: T }, side: Side): T => (side === "Buy" ? book.bids : book.asks);
const isWorse = (side: Side, a: Price, b: Price): boolean => (side === "Buy" ? a < b : a > b);

/** The book of one file pair. Give it the first orderbook row, then `next` for every following row. */
export class LobsterBook {
  readonly client = new L3Client();
  unknown = 0;
  revealed = 0;
  private feedSeq = 0;
  private row = 1;
  private nextReserved = FIRST_RESERVED_ID;
  /** The id of the last unknown order at each side and price (it may be used up by now). */
  private readonly unknownAt = { Buy: new Map<Price, OrderId>(), Sell: new Map<Price, OrderId>() };

  /** `onMessage` sees every message of the rebuilt feed. */
  constructor(
    private published: PublishedBook,
    private readonly onMessage: (m: L3Message) => void = () => {},
  ) {
    for (const side of SIDES) for (const [price, qty] of levelsOf(published, side)) this.addUnknown(side, price, qty);
  }

  /** Apply one message; `published` is the orderbook row after it. Returns why the message was skipped, if it was. */
  next(message: LobsterMessage | undefined, published: PublishedBook): SkipReason | undefined {
    this.row++;
    const skipped = message === undefined ? "unreadable row" : this.apply(message);
    for (const side of SIDES) this.followView(side, levelsOf(this.published, side), levelsOf(published, side));
    this.published = published;
    return skipped;
  }

  /** The first difference between the best `n` rebuilt levels and the published ones. */
  difference(n: number): string | undefined {
    const ours = this.client.top(n);
    for (const side of SIDES) {
      const want = levelsOf(this.published, side).slice(0, n);
      const got = levelsOf(ours, side);
      for (let i = 0; i < Math.max(want.length, got.length); i++) {
        const [w, g] = [want[i], got[i]];
        if (w?.[0] === g?.[0] && w?.[1] === g?.[1]) continue;
        const show = (l: readonly [Price, number] | undefined) => (l === undefined ? "nothing" : `${l[1]} at ${l[0]}`);
        return `${side === "Buy" ? "bid" : "ask"} level ${i + 1}: rebuilt ${show(g)}, the file has ${show(w)}`;
      }
    }
    return undefined;
  }

  private apply(m: LobsterMessage): SkipReason | undefined {
    switch (m.type) {
      case "HiddenExecution":
        return "hidden execution: never in the visible book";
      case "Cross":
        return "cross trade: not a change of the visible book";
      case "Halt":
        return "trading halt message: no change of the book";
      case "New":
        if (this.client.order(m.orderId) !== undefined) return "new order with an id that is already in the book";
        this.send({ type: "OrderAdded", ...this.header(), orderId: m.orderId, side: m.side, price: m.price, qty: m.qty });
        return undefined;
      case "PartialCancel":
      case "Delete":
      case "Execution":
        return this.takeOff(m);
      default:
        return assertNever(m);
    }
  }

  /** Cancel, delete and execution all take `m.qty` off one resting order. */
  private takeOff(m: TakesOff): SkipReason | undefined {
    const known = this.client.order(m.orderId);
    const order = known ?? this.unknownOrder(m.side, m.price);
    if (order === undefined) return "unknown order at a level that is not in the book";
    if (order.side !== m.side || order.price !== m.price) return "price or side differs from the order in the book";
    const left = order.qty - m.qty;
    if (known === undefined) {
      if (left < 0) return "unknown order: size does not fit the unknown part of its level";
      this.unknown++;
    } else if (left < 0 || (m.type === "Delete" && left !== 0) || (m.type === "PartialCancel" && left === 0)) {
      return "size does not fit what is left of the order"; // a delete takes all of it, a partial cancel does not
    }
    const { orderId } = order;
    if (m.type === "Execution") {
      this.send({ type: "Trade", ...this.header(), makerId: orderId, price: m.price, qty: m.qty, aggressorSide: m.side === "Buy" ? "Sell" : "Buy" });
    }
    if (left === 0) this.send({ type: "OrderRemoved", ...this.header(), orderId });
    else this.send({ type: "OrderReduced", ...this.header(), orderId, qty: valid(qty(left)) });
    return undefined;
  }

  /** Forget levels that dropped out of view, and take over levels that came into view from below the old one. */
  private followView(side: Side, before: readonly (readonly [Price, Qty])[], now: readonly (readonly [Price, Qty])[]): void {
    const last = now.at(-1);
    if (now.length === this.published.depth && last !== undefined) {
      for (const [price] of levelsOf(this.client.top(now.length + 2), side)) {
        if (!isWorse(side, price, last[0])) continue;
        for (const { orderId } of this.client.ordersAt(side, price)) this.send({ type: "OrderRemoved", ...this.header(), orderId });
      }
    }
    const lastBefore = before.at(-1);
    if (before.length < this.published.depth || lastBefore === undefined) return; // the whole side was in view
    for (const [price, qty] of now) {
      if (!isWorse(side, price, lastBefore[0])) continue;
      this.addUnknown(side, price, qty);
      this.revealed++;
    }
  }

  private addUnknown(side: Side, price: Price, qty: Qty): void {
    const id = valid(orderId(this.nextReserved++));
    this.unknownAt[side].set(price, id);
    this.send({ type: "OrderAdded", ...this.header(), orderId: id, side, price, qty });
  }

  /** The unknown order of a level, if there is any quantity left of it. */
  private unknownOrder(side: Side, price: Price): ReturnType<L3Client["order"]> {
    const id = this.unknownAt[side].get(price);
    return id === undefined ? undefined : this.client.order(id);
  }

  /** The feed's own gap-free seq; the "event" of a message is the row of the file. */
  private header(): { seq: number; eventSeq: SeqNo } {
    return { seq: ++this.feedSeq, eventSeq: valid(seqNo(this.row)) };
  }

  private send(message: L3Message): void {
    const r = this.client.apply(message);
    if (!r.ok) throw new Error(r.error); // our own numbering has no gaps
    this.onMessage(message);
  }
}

/** Numbers that are right by construction; anything else is a bug in this file. */
function valid<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

/**
 * Rebuild the book from the texts of a message file and its orderbook file, comparing the best `levels` levels.
 * `check`, if given, compares every execution with our own engine.
 */
export function rebuild(messageText: string, bookText: string, levels = Infinity, check?: EngineCheck): RebuildReport {
  const r = new Rebuild(messageText, bookText, levels, check);
  while (r.next());
  return r.report();
}

/** The same, row by row, so that a caller can look at the book on the way. */
export class Rebuild {
  /** Rows that both files have. */
  readonly total: number;
  /** The row that was compared last; its message is undefined if it could not be read. */
  last: { readonly message: LobsterMessage | undefined; readonly published: PublishedBook } | undefined;
  private readonly messages: readonly string[];
  private readonly books: readonly string[];
  private readonly problems: string[] = [];
  private readonly skipped = new Map<SkipReason, number>();
  private rows = 0;
  private applied = 0;
  private book: LobsterBook | undefined;
  private depth: number | undefined;
  private mismatch: string | undefined;

  constructor(
    messageText: string,
    bookText: string,
    private readonly levels = Infinity,
    private readonly check?: EngineCheck,
  ) {
    this.messages = lines(messageText);
    this.books = lines(bookText);
    this.total = Math.min(this.messages.length, this.books.length);
    if (this.messages.length !== this.books.length) this.problems.push(`the files do not belong together: ${this.messages.length} messages, ${this.books.length} orderbook rows`);
  }

  /** Apply and compare the next row. False if there is none, or if a row did not match. */
  next(): boolean {
    const row = this.rows + 1;
    const [messageLine, bookLine] = [this.messages[row - 1], this.books[row - 1]];
    if (messageLine === undefined || bookLine === undefined || this.mismatch !== undefined) return false;
    const message = parseMessage(messageLine);
    if (!message.ok) this.problems.push(`messages line ${row}: ${message.error}`);
    const published = parsePublishedBook(bookLine);
    const problem = !published.ok ? published.error : published.value.depth !== (this.depth ?? published.value.depth) ? `${published.value.depth} levels instead of ${this.depth}` : undefined;
    if (!published.ok || problem !== undefined) {
      this.problems.push(`orderbook line ${row}: ${problem}`);
      this.mismatch = `row ${row}: no readable orderbook row to compare with`;
      return false;
    }
    this.depth = published.value.depth;
    this.rows = row;
    this.last = { message: message.ok ? message.value : undefined, published: published.value };
    let reason: SkipReason | undefined;
    if (this.book === undefined) {
      this.book = new LobsterBook(published.value, (m) => this.check?.take(m));
      reason = "first row: already in the starting book";
    } else {
      reason = this.book.next(this.last.message, published.value);
    }
    if (reason === undefined) this.applied++;
    else this.skipped.set(reason, (this.skipped.get(reason) ?? 0) + 1);
    this.check?.endOfRow(this.book.client);
    const difference = this.book.difference(this.levels);
    if (difference !== undefined) this.mismatch = `row ${row}: ${difference}`;
    return this.mismatch === undefined;
  }

  /** What was found so far. */
  report(): RebuildReport {
    const { rows, applied, skipped, problems, mismatch, book } = this;
    return { rows, applied, unknown: book?.unknown ?? 0, revealed: book?.revealed ?? 0, skipped, problems, mismatch, book: book?.client.top(Infinity) ?? { bids: [], asks: [] } };
  }
}

/** The report as the CLI prints it. */
export function showReport(r: RebuildReport): string {
  const skipped = [...r.skipped.values()].reduce((a, b) => a + b, 0);
  return [
    `rows read:     ${r.rows}`,
    `rows applied:  ${r.applied}, ${r.unknown} of them about an order that the file never introduced`,
    `rows skipped:  ${skipped}`,
    ...[...r.skipped].map(([reason, n]) => `  ${String(n).padStart(8)}  ${reason}`),
    `levels taken from the orderbook file when they came into view: ${r.revealed}`,
    ...r.problems.map((p) => `problem: ${p}`),
    r.mismatch === undefined ? "book matches on every row" : `FIRST MISMATCH at ${r.mismatch}`,
  ].join("\n");
}

/** The lines of a file, without the empty one after the last newline. Windows line ends are fine. */
function lines(text: string): string[] {
  const out = text.split(/\r?\n/);
  if (out.at(-1) === "") out.pop();
  return out;
}
