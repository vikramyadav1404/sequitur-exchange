// The Real data page's link to the LOBSTER adapter (src/adapters, D52): the same rebuild as `npm run lobster`,
// a few rows at a time, so the page can show the two books next to each other on the way.

import type { LobsterMessage } from "../../../src/adapters/lobster.js";
import { EngineCheck } from "../../../src/adapters/lobsterEngine.js";
import { Rebuild, type RebuildReport } from "../../../src/adapters/lobsterRebuild.js";
import { assertNever } from "../../../src/domain/types.js";
import exampleMessages from "../../../examples/lobster/tiny_message_3.csv?raw";
import exampleBooks from "../../../examples/lobster/tiny_orderbook_3.csv?raw";

export type Files = { readonly name: string; readonly messages: string; readonly books: string };
export const EXAMPLE: Files = { name: "examples/lobster (written by hand)", messages: exampleMessages, books: exampleBooks };

export type Pair = { readonly price: number; readonly rebuilt: number | undefined; readonly published: number | undefined };

export class Comparison {
  readonly check = new EngineCheck();
  private readonly run: Rebuild;

  constructor(files: Files) {
    this.run = new Rebuild(files.messages, files.books, Infinity, this.check);
    this.run.next(); // the first row is the starting book
  }

  get total(): number {
    return this.run.total;
  }
  /** Price levels a side that the orderbook file has room for. */
  get depth(): number {
    return this.run.last?.published.depth ?? 0;
  }
  get message(): LobsterMessage | undefined {
    return this.run.last?.message;
  }
  report(): RebuildReport {
    return this.run.report();
  }
  /** Compare up to `count` more rows. False when there is nothing left to compare. */
  advance(count: number): boolean {
    for (let i = 0; i < count; i++) if (!this.run.next()) return false;
    return true;
  }
  /** Both books, price by price, as they are after the last row. */
  pairs(side: "asks" | "bids"): Pair[] {
    const published = this.run.last?.published;
    if (published === undefined) return [];
    const rebuilt = new Map<number, number>(this.report().book[side].slice(0, published.depth));
    const file = new Map<number, number>(published[side]);
    const prices = [...new Set([...rebuilt.keys(), ...file.keys()])].sort((a, b) => (side === "asks" ? a - b : b - a));
    return prices.map((price) => ({ price, rebuilt: rebuilt.get(price), published: file.get(price) }));
  }
}

/** The same files with one share too many in one new order, to show that the comparison notices it. */
export function withOneShareMore(files: Files): { files: Files; row: number } | undefined {
  const lines = files.messages.split("\n");
  for (let i = Math.max(1, Math.floor(lines.length * 0.35)); i < lines.length; i++) {
    const cells = (lines[i] ?? "").split(",");
    if (cells[1] !== "1") continue;
    cells[3] = String(Number(cells[3]) + 1);
    lines[i] = cells.join(",");
    return { files: { ...files, messages: lines.join("\n") }, row: i + 1 };
  }
  return undefined;
}

// ---------- text for the UI ----------

/** A LOBSTER price is in units of 0.0001 dollars. */
export const dollars = (price: number): string => {
  const whole = Math.floor(price / 10_000);
  const rest = String(price % 10_000).padStart(4, "0");
  return `${whole}.${rest.endsWith("00") ? rest.slice(0, 2) : rest}`;
};

export function clock(timeNs: number): string {
  const ms = Math.floor(timeNs / 1e6);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(Math.floor(ms / 3_600_000))}:${two(Math.floor(ms / 60_000) % 60)}:${two(Math.floor(ms / 1000) % 60)}.${String(ms % 1000).padStart(3, "0")}`;
}

export function describeMessage(m: LobsterMessage | undefined): string {
  if (m === undefined) return "This row could not be read";
  switch (m.type) {
    case "New":
      return `New order to ${m.side === "Buy" ? "buy" : "sell"} ${m.qty} at ${dollars(m.price)}`;
    case "PartialCancel":
      return `${m.qty} of an order at ${dollars(m.price)} are cancelled`;
    case "Delete":
      return `An order for ${m.qty} at ${dollars(m.price)} is deleted`;
    case "Execution":
      return `Trade: ${m.qty} at ${dollars(m.price)}`;
    case "HiddenExecution":
      return "A hidden order trades. It never was in the visible book";
    case "Cross":
      return "Cross trade. The visible book does not change";
    case "Halt":
      return "Trading halt message. The book does not change";
    default:
      return assertNever(m);
  }
}
