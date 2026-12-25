// Expect-style story printer: after each command, print the command, its outputs (one line each)
// and the rendered book. Used with inline snapshots, so a test reads like a short trading story.

import { renderBook } from "../../src/book/render.js";
import type { Book } from "../../src/domain/book.js";
import { assertNever, type Command, type EngineCommand, type Output } from "../../src/domain/types.js";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { MemoryLogWriter } from "../../src/log/eventLog.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import type { FeedMessage } from "../../src/marketdata/feed.js";
import { P1, P2 } from "./builders.js";

/** The participant is printed only when it is not the builders' default for that side (buy P1, sell P2). */
const who = (p: string, side: "Buy" | "Sell") => (p === (side === "Buy" ? P1 : P2) ? "" : ` [${p}]`);
const stp = (c: { stp?: string }) => (c.stp === undefined ? "" : ` stp=${c.stp}`);

/** One short line per command. */
export function showCmd(c: Command): string {
  switch (c.type) {
    case "NewLimit":
      return `${c.postOnly === true ? "post-only " : ""}${c.side.toLowerCase()} #${c.orderId} ${c.qty}@${c.price}${who(c.participant, c.side)}${stp(c)}`;
    case "NewFOK":
      return `fok ${c.side.toLowerCase()} #${c.orderId} ${c.qty}@${c.price}${who(c.participant, c.side)}${stp(c)}`;
    case "NewIOC":
      return `ioc ${c.side.toLowerCase()} #${c.orderId} ${c.qty}@${c.price}${who(c.participant, c.side)}${stp(c)}`;
    case "NewMarket":
      return `market ${c.side.toLowerCase()} #${c.orderId} ${c.qty}${who(c.participant, c.side)}${stp(c)}`;
    case "Cancel":
      return `cancel #${c.orderId}`;
    case "Amend":
      return `amend #${c.orderId}${c.newPrice === undefined ? "" : ` price=${c.newPrice}`}${c.newTotalQty === undefined ? "" : ` whole=${c.newTotalQty}`}${c.newQty === undefined ? "" : ` qty=${c.newQty}`}`;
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
      return o.auction === true ? `Fill (auction) sell #${o.makerId} / buy #${o.takerId} ${o.qty}@${o.price}` : `Fill #${o.makerId} <- #${o.takerId} ${o.qty}@${o.price}`;
    case "Cancelled":
      return `Cancelled #${o.orderId} (${o.remainingQty} left)${o.selfMatch === true ? " [self-match]" : ""}${o.byAmend === true ? " [by its amend]" : ""}`;
    case "Amended":
      return `Amended #${o.orderId} -> ${o.qty}@${o.price}${o.filled === undefined ? "" : `, ${o.filled} filled before`}`;
    case "Reduced":
      return `Reduced #${o.orderId} by ${o.by} (${o.remainingQty} left) [self-match]`;
    case "PhaseChanged":
      return `Phase -> ${o.phase}`;
    case "PhaseChangeRejected":
      return `PhaseChange ${o.from} -> ${o.to} rejected${o.halted === true ? ": it would trade, and the market is halted" : ""}`;
    case "Uncrossed":
      return o.price === null ? "Uncrossed: nothing can trade" : `Uncrossed at ${o.price}, volume ${o.volume}`;
    case "Halted":
      return `Halted since e${o.since}`;
    case "Resumed":
      return o.since === null ? "Resumed, but it was not halted" : `Resumed, it was halted since e${o.since}`;
    case "AllCancelled":
      return `All cancelled: ${o.orders}`;
    case "CancelAllRejected":
      return `Cancel all: rejected (${o.reason})`;
    case "Disabled":
      return `Disabled since e${o.since}`;
    case "Enabled":
      return o.since === null ? "Enabled, but he was not disabled" : `Enabled, he was disabled since e${o.since}`;
    default:
      return assertNever(o);
  }
}

/** Feed message in one line, without noise fields. */
export function showFeed(m: FeedMessage): string {
  if (m.type === "Trade") return `f${m.seq} e${m.eventSeq} Trade ${m.qty}@${m.price} aggressor=${m.aggressorSide}`;
  if (m.type === "Indicative") return `f${m.seq} e${m.eventSeq} Indicative ${m.price ?? "-"} vol ${m.volume} imbalance ${m.imbalance}${m.imbalanceSide === null ? "" : ` ${m.imbalanceSide}`}`;
  return `f${m.seq} e${m.eventSeq} L2 ${m.side} ${m.price} -> ${m.newTotalQty}`;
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

/** One line for any engine command (order commands as in showCmd, plus control commands). */
export function showEngineCmd(c: EngineCommand): string {
  if (c.type === "ConfigSet") return `config ${JSON.stringify(c.config)}`;
  if (c.type === "PhaseChange") {
    const extra = c.to === "AuctionInput" ? ` ref=${c.referencePrice} band=${c.bandPercent}%` : c.to === "AuctionRandomClose" ? ` seed=${c.seed} window=${c.window}` : "";
    return `phase ${c.to}${extra}`;
  }
  if (c.type === "Halt" || c.type === "Resume") return c.type.toLowerCase();
  if (c.type === "CancelAll") return `cancel all orders of ${c.participant}`;
  if (c.type === "OperatorCancel") return `operator cancels all orders of ${c.everybody === true ? "everybody" : c.participant}`;
  if (c.type === "Disable" || c.type === "Enable") return `${c.type.toLowerCase()} ${c.participant}`;
  return showCmd(c);
}

/**
 * Run engine commands through the live exchange (risk gate included) and print, per event:
 * the command, its outputs and the book; at the end the risk positions and last trade price.
 */
export function engineStory(cmds: readonly EngineCommand[]): string {
  const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
  const lines: string[] = [];
  for (const c of cmds) {
    const { event, outputs } = ex.submit(c);
    lines.push(`e${event.seq}. ${showEngineCmd(c)}`, ...outputs.map((o) => `   ${showOut(o)}`), indent(renderBook(ex.current().book.snapshot()), "   | "));
  }
  const r = ex.current().risk;
  lines.push(`positions ${JSON.stringify([...r.positions.entries()])} last trade ${r.lastTradePrice ?? "-"}`);
  return lines.join("\n");
}
