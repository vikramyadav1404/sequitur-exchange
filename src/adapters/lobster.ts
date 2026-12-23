// LOBSTER FILE FORMAT (D52): NASDAQ order-book data as two CSV files without headers, one row per event.
// Format documentation: https://php.lobsterdata.com/info/DataStructure.php
//
// Message file, 6 columns: time, type, order id, size, price, direction
//   time       seconds after midnight, up to 9 decimals; a few times in real files have more (B10)
//   type       1 new limit order        2 partial cancel          3 delete
//              4 execution of a visible order   5 execution of a hidden order
//              6 cross trade            7 trading halt (price -1 halted, 0 quoting again, 1 trading again)
//   size       shares
//   price      dollars x 10000, so always an integer
//   direction  1 = the resting order is a buy, -1 = a sell (also for executions)
// Orderbook file, 4 columns per level: ask price, ask size, bid price, bid size, best level first.
//   Row k is the book right after message k. An empty level has size 0 and price 9999999999 / -9999999999.
//
// Units: one engine tick is one LOBSTER price unit (0.0001 dollars) and one lot is one share, so no price or size
// is ever rounded. Every value goes through the validating constructors; a bad row is an error, never a throw.

import { err, ok, orderId, price, qty, type OrderId, type Price, type Qty, type Result, type Side } from "../domain/types.js";

type OnOrder = { readonly timeNs: number; readonly orderId: OrderId; readonly side: Side; readonly price: Price; readonly qty: Qty };

/** `side` is the side of the resting order; `qty` is the size of the event, not what is left of the order. */
export type LobsterMessage =
  | ({ readonly type: "New" } & OnOrder)
  | ({ readonly type: "PartialCancel" | "Delete" | "Execution" } & OnOrder)
  | { readonly type: "HiddenExecution" | "Cross" | "Halt"; readonly timeNs: number };

/** One row of the orderbook file: only the occupied levels, best first. `depth` = levels the file has room for. */
export type PublishedBook = {
  readonly depth: number;
  readonly bids: readonly (readonly [Price, Qty])[];
  readonly asks: readonly (readonly [Price, Qty])[];
};

/** Ids from here on are free for the rebuild's own use, so a file may not contain them. */
export const FIRST_RESERVED_ID = 2 ** 52;

const NO_ASK = 9_999_999_999;
const NO_BID = -9_999_999_999;
const DAY_NS = 86_400 * 1e9;
const TYPES = { "1": "New", "2": "PartialCancel", "3": "Delete", "4": "Execution", "5": "HiddenExecution", "6": "Cross", "7": "Halt" } as const;

export function parseMessage(line: string): Result<LobsterMessage> {
  const cells = line.split(",");
  const [time = "", code = "", id = "", size = "", px = "", direction = ""] = cells;
  if (cells.length !== 6) return err(`expected 6 columns, got ${cells.length}`);
  const timeNs = parseTime(time);
  if (!timeNs.ok) return timeNs;
  if (!Object.hasOwn(TYPES, code)) return err(`unknown event type ${JSON.stringify(code)}`);
  const type = TYPES[code as keyof typeof TYPES];
  if (type === "HiddenExecution" || type === "Cross" || type === "Halt") return ok({ type, timeNs: timeNs.value });

  const o = integer(id, "order id", orderId);
  if (!o.ok) return o;
  if (o.value >= FIRST_RESERVED_ID) return err(`order id ${id} is too large`);
  const q = integer(size, "size", qty);
  if (!q.ok) return q;
  const p = integer(px, "price", price);
  if (!p.ok) return p;
  if (direction !== "1" && direction !== "-1") return err(`direction must be 1 or -1, got ${JSON.stringify(direction)}`);
  return ok({ type, timeNs: timeNs.value, orderId: o.value, side: direction === "1" ? "Buy" : "Sell", price: p.value, qty: q.value });
}

export function parsePublishedBook(line: string): Result<PublishedBook> {
  const cells = line.split(",");
  if (cells.length % 4 !== 0) return err(`expected 4 columns per level, got ${cells.length} columns`);
  const depth = cells.length / 4;
  const side = (offset: number, empty: number, better: (a: Price, b: Price) => boolean): Result<[Price, Qty][]> => {
    const name = empty === NO_ASK ? "ask" : "bid";
    const levels: [Price, Qty][] = [];
    for (let i = 0; i < depth; i++) {
      const [px = "", size = ""] = cells.slice(4 * i + offset, 4 * i + offset + 2);
      if (size === "0" && px === String(empty)) continue;
      const p = integer(px, `${name} price ${i + 1}`, price);
      if (!p.ok) return p;
      const q = integer(size, `${name} size ${i + 1}`, qty);
      if (!q.ok) return q;
      const last = levels.at(-1);
      if (levels.length < i) return err(`${name} level ${i + 1} follows an empty level`);
      if (last !== undefined && !better(last[0], p.value)) return err(`${name} level ${i + 1} is not worse than the level before it`);
      levels.push([p.value, q.value]);
    }
    return ok(levels);
  };
  const asks = side(0, NO_ASK, (a, b) => a < b);
  if (!asks.ok) return asks;
  const bids = side(2, NO_BID, (a, b) => a > b);
  if (!bids.ok) return bids;
  return ok({ depth, asks: asks.value, bids: bids.value });
}

/** Seconds as integer nanoseconds, never through a float. Digits after the 9th decimal are rounded to the nearest one. */
function parseTime(text: string): Result<number> {
  const m = /^(\d{1,5})(?:\.(\d{1,9})(\d*))?$/.exec(text);
  const ns = m === null ? NaN : Number(m[1]) * 1e9 + Number((m[2] ?? "").padEnd(9, "0")) + ((m[3] ?? "") >= "5" ? 1 : 0);
  return ns <= DAY_NS ? ok(ns) : err(`time ${JSON.stringify(text)} is not seconds after midnight`);
}

function integer<T>(text: string, name: string, make: (n: number) => Result<T>): Result<T> {
  if (!/^-?\d+$/.test(text)) return err(`${name} ${JSON.stringify(text)} is not an integer`);
  const r = make(Number(text));
  return r.ok ? r : err(`${name}: ${r.error}`);
}
