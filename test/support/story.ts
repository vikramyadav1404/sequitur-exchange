// Expect-style story printer: after each command, print the command, its outputs (one line each)
// and the rendered book. Used with inline snapshots, so a test reads like a short trading story.

import { renderBook } from "../../src/book/render.js";
import type { Book } from "../../src/domain/book.js";
import { assertNever, type Command, type Output } from "../../src/domain/types.js";
import type { FeedMessage } from "../../src/marketdata/feed.js";
import { P1 } from "./builders.js";

const who = (p: string) => (p === P1 ? "" : ` [${p}]`);

/** One short line per command. Participant is shown only when it is not the default P1. */
export function showCmd(c: Command): string {
  switch (c.type) {
    case "NewLimit":
      return `${c.postOnly === true ? "post-only " : ""}${c.side.toLowerCase()} #${c.orderId} ${c.qty}@${c.price}${who(c.participant)}`;
    case "NewFOK":
      return `fok ${c.side.toLowerCase()} #${c.orderId} ${c.qty}@${c.price}${who(c.participant)}`;
    case "NewIOC":
      return `ioc ${c.side.toLowerCase()} #${c.orderId} ${c.qty}@${c.price}${who(c.participant)}`;
    case "NewMarket":
      return `market ${c.side.toLowerCase()} #${c.orderId} ${c.qty}${who(c.participant)}`;
    case "Cancel":
      return `cancel #${c.orderId}`;
    default:
      return assertNever(c);
  }
}

/** One short line per output. A fill is `maker <- taker qty@price`. */
export function showOut(o: Output): string {
  switch (o.type) {
    case "Accepted":
      return `Accepted #${o.orderId}`;
    case "Rejected":
      return `Rejected #${o.orderId} (${o.reason})`;
    case "Fill":
      return `Fill #${o.makerId} <- #${o.takerId} ${o.qty}@${o.price}`;
    case "Cancelled":
      return `Cancelled #${o.orderId} (${o.remainingQty} left)`;
    default:
      return assertNever(o);
  }
}

/** Feed message in one line, without noise fields. */
export function showFeed(m: FeedMessage): string {
  return m.type === "Trade"
    ? `f${m.seq} e${m.eventSeq} Trade ${m.qty}@${m.price} aggressor=${m.aggressorSide}`
    : `f${m.seq} e${m.eventSeq} L2 ${m.side} ${m.price} -> ${m.newTotalQty}`;
}

const indent = (text: string, pad: string) => text.split("\n").map((l) => pad + l).join("\n");

/** Apply `cmds` to `book` and return the story: command, outputs, book after each step. */
export function story(book: Book, cmds: readonly Command[]): string {
  return cmds
    .map((c, i) => {
      const outs = book.apply(c).map((o) => `   ${showOut(o)}`);
      return [`${i + 1}. ${showCmd(c)}`, ...outs, indent(renderBook(book.snapshot()), "   | ")].join("\n");
    })
    .join("\n");
}
