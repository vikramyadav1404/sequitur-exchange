// APPEND-ONLY EVENT LOG (NDJSON: one JSON record per line).
// Record format (contract): {"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"side":"Buy","price":100,"qty":5}}
// Keys are always written in the same order, so the same events always give the same bytes.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  assertNever,
  err,
  ok,
  orderId,
  price,
  qty,
  seqNo,
  type Command,
  type Result,
  type SequencedEvent,
  type Side,
} from "../domain/types.js";

export interface LogWriter {
  append(event: SequencedEvent): void;
}

/** Encode one event as one line (without the trailing newline). */
export function encodeEvent(e: SequencedEvent): string {
  const c = e.command;
  let command: Record<string, unknown>;
  switch (c.type) {
    case "NewLimit":
    case "NewIOC":
      command = { type: c.type, orderId: c.orderId, side: c.side, price: c.price, qty: c.qty };
      break;
    case "NewMarket":
      command = { type: c.type, orderId: c.orderId, side: c.side, qty: c.qty };
      break;
    case "Cancel":
      command = { type: c.type, orderId: c.orderId };
      break;
    default:
      return assertNever(c);
  }
  return JSON.stringify({ seq: e.seq, ts: e.ts, command });
}

/** Appends each event to a file. Never rewrites existing lines. */
export class FileLogWriter implements LogWriter {
  constructor(private readonly path: string) {}
  append(event: SequencedEvent): void {
    appendFileSync(this.path, encodeEvent(event) + "\n", { encoding: "utf8", flag: "a" });
  }
}

/** Keeps encoded lines in memory (tests). */
export class MemoryLogWriter implements LogWriter {
  readonly lines: string[] = [];
  append(event: SequencedEvent): void {
    this.lines.push(encodeEvent(event));
  }
  text(): string {
    return this.lines.map((l) => l + "\n").join("");
  }
}

/** Start a new empty log file (truncates). Only for tools that create a fresh log, e.g. the sample generator. */
export function createEmptyLog(path: string): void {
  writeFileSync(path, "", "utf8");
}

// ---------- reading ----------

/** Parse log text. Every line is validated back into a typed event; bad lines are reported with their line number. */
export function parseLog(text: string): Result<SequencedEvent[], string[]> {
  const events: SequencedEvent[] = [];
  const errors: string[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const lineNo = i + 1;
    if (line.trim() === "") {
      if (i !== lines.length - 1) errors.push(`line ${lineNo}: empty line`);
      return;
    }
    const r = parseEventLine(line);
    if (r.ok) events.push(r.value);
    else errors.push(`line ${lineNo}: ${r.error}`);
  });
  return errors.length > 0 ? err(errors) : ok(events);
}

export function readLog(path: string): Result<SequencedEvent[], string[]> {
  return parseLog(readFileSync(path, "utf8"));
}

export function parseEventLine(line: string): Result<SequencedEvent> {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return err("not valid JSON");
  }
  if (!isObject(raw)) return err("record is not an object");
  const extra = Object.keys(raw).filter((k) => !["seq", "ts", "command"].includes(k));
  if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);

  const seq = typeof raw["seq"] === "number" ? seqNo(raw["seq"]) : err("seq must be a number");
  if (!seq.ok) return seq;
  if (seq.value === 0) return err("seq must start at 1");
  const ts = raw["ts"];
  if (typeof ts !== "number" || !Number.isSafeInteger(ts)) return err("ts must be an integer");
  const command = parseCommand(raw["command"]);
  if (!command.ok) return err(`command: ${command.error}`);
  return ok({ seq: seq.value, ts, command: command.value });
}

export function parseCommand(raw: unknown): Result<Command> {
  if (!isObject(raw)) return err("not an object");
  const type = raw["type"];
  const allowed: Record<string, readonly string[]> = {
    NewLimit: ["type", "orderId", "side", "price", "qty"],
    NewIOC: ["type", "orderId", "side", "price", "qty"],
    NewMarket: ["type", "orderId", "side", "qty"],
    Cancel: ["type", "orderId"],
  };
  if (typeof type !== "string" || !(type in allowed)) return err(`unknown type ${JSON.stringify(type)}`);
  const extra = Object.keys(raw).filter((k) => !(allowed[type] as readonly string[]).includes(k));
  if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);

  const id = num(raw["orderId"], orderId);
  if (!id.ok) return id;
  if (type === "Cancel") return ok({ type: "Cancel", orderId: id.value });

  const side = raw["side"];
  if (side !== "Buy" && side !== "Sell") return err(`side must be "Buy" or "Sell"`);
  const q = num(raw["qty"], qty);
  if (!q.ok) return q;
  if (type === "NewMarket") return ok({ type: "NewMarket", orderId: id.value, side: side as Side, qty: q.value });

  const p = num(raw["price"], price);
  if (!p.ok) return p;
  return ok({ type: type as "NewLimit" | "NewIOC", orderId: id.value, side: side as Side, price: p.value, qty: q.value });
}

function num<T>(v: unknown, make: (n: number) => Result<T>): Result<T> {
  return typeof v === "number" ? make(v) : err(`expected a number, got ${JSON.stringify(v)}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
