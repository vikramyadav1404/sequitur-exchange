// APPEND-ONLY EVENT LOG (NDJSON: one JSON record per line).
// Record format v2 (contract, D22) - the writer always writes this:
//   {"v":2,"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"participant":"P1","side":"Buy","price":100,"qty":5}}
// Record format v1 (still read, never written): no "v" field and no "participant";
//   new orders from a v1 record get the participant LEGACY_PARTICIPANT.
// Optional fields (written only when set, so older v2 lines keep their exact bytes):
//   NewLimit "postOnly":true (D28). NewFOK has the same fields as NewIOC (D27).
// Keys are always written in the same order, so the same events always give the same bytes.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  assertNever,
  err,
  ok,
  orderId,
  participantId,
  price,
  qty,
  seqNo,
  type Command,
  type ParticipantId,
  type Result,
  type SequencedEvent,
  type Side,
} from "../domain/types.js";

/** Version the writer puts on every record. */
export const LOG_VERSION = 2;

/** Participant given to new orders read from a v1 record (they had no participant field) (D22). */
export const LEGACY_PARTICIPANT = "legacy" as ParticipantId;

export interface LogWriter {
  append(event: SequencedEvent): void;
}

/** Encode one event as one line (without the trailing newline). */
export function encodeEvent(e: SequencedEvent): string {
  const c = e.command;
  let command: Record<string, unknown>;
  switch (c.type) {
    case "NewLimit":
      command = { type: c.type, orderId: c.orderId, participant: c.participant, side: c.side, price: c.price, qty: c.qty };
      if (c.postOnly === true) command["postOnly"] = true;
      break;
    case "NewIOC":
    case "NewFOK":
      command = { type: c.type, orderId: c.orderId, participant: c.participant, side: c.side, price: c.price, qty: c.qty };
      break;
    case "NewMarket":
      command = { type: c.type, orderId: c.orderId, participant: c.participant, side: c.side, qty: c.qty };
      break;
    case "Cancel":
      command = { type: c.type, orderId: c.orderId };
      break;
    default:
      return assertNever(c);
  }
  return JSON.stringify({ v: LOG_VERSION, seq: e.seq, ts: e.ts, command });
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
  const version = raw["v"] === undefined ? 1 : raw["v"];
  if (version !== 1 && version !== 2) return err(`unsupported log version ${JSON.stringify(raw["v"])}`);
  if (version === 1 && "v" in raw) return err("v1 records have no \"v\" field");
  const keys = version === 1 ? ["seq", "ts", "command"] : ["v", "seq", "ts", "command"];
  const extra = Object.keys(raw).filter((k) => !keys.includes(k));
  if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);
  const missing = keys.filter((k) => !(k in raw));
  if (missing.length > 0) return err(`missing field(s): ${missing.join(", ")}`);

  const seq = typeof raw["seq"] === "number" ? seqNo(raw["seq"]) : err("seq must be a number");
  if (!seq.ok) return seq;
  if (seq.value === 0) return err("seq must start at 1");
  const ts = raw["ts"];
  if (typeof ts !== "number" || !Number.isSafeInteger(ts)) return err("ts must be an integer");
  const command = parseCommand(raw["command"], version);
  if (!command.ok) return err(`command: ${command.error}`);
  return ok({ seq: seq.value, ts, command: command.value });
}

/** Parse one command object. `version` decides whether new orders carry a participant (v2) or not (v1). */
export function parseCommand(raw: unknown, version: 1 | 2 = LOG_VERSION): Result<Command> {
  if (!isObject(raw)) return err("not an object");
  const type = raw["type"];
  const who = version === 1 ? [] : ["participant"];
  const allowed: Record<string, readonly string[]> = {
    NewLimit: ["type", "orderId", ...who, "side", "price", "qty"],
    NewIOC: ["type", "orderId", ...who, "side", "price", "qty"],
    NewMarket: ["type", "orderId", ...who, "side", "qty"],
    Cancel: ["type", "orderId"],
    ...(version === 1 ? {} : { NewFOK: ["type", "orderId", "participant", "side", "price", "qty"] }),
  };
  // Fields that may be left out. They only exist in v2.
  const optional: Record<string, readonly string[]> = version === 1 ? {} : { NewLimit: ["postOnly"] };
  // Object.hasOwn, not `in`: `in` also matches inherited names like "toString" (BUG_DIARY B1).
  if (typeof type !== "string" || !Object.hasOwn(allowed, type)) return err(`unknown type ${JSON.stringify(type)}`);
  const fields = allowed[type] as readonly string[];
  const maybe = optional[type] ?? [];
  const extra = Object.keys(raw).filter((k) => !fields.includes(k) && !maybe.includes(k));
  if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);
  const missing = fields.filter((k) => !(k in raw));
  if (missing.length > 0) return err(`missing field(s): ${missing.join(", ")}`);

  const id = num(raw["orderId"], orderId);
  if (!id.ok) return id;
  if (type === "Cancel") return ok({ type: "Cancel", orderId: id.value });

  let participant: ParticipantId = LEGACY_PARTICIPANT;
  if (version !== 1) {
    const w = raw["participant"];
    const pr = typeof w === "string" ? participantId(w) : err(`participant must be a string`);
    if (!pr.ok) return pr;
    participant = pr.value;
  }
  const side = raw["side"];
  if (side !== "Buy" && side !== "Sell") return err(`side must be "Buy" or "Sell"`);
  const q = num(raw["qty"], qty);
  if (!q.ok) return q;
  if (type === "NewMarket") return ok({ type: "NewMarket", orderId: id.value, participant, side: side as Side, qty: q.value });

  const p = num(raw["price"], price);
  if (!p.ok) return p;
  if (type === "NewLimit" && "postOnly" in raw) {
    if (raw["postOnly"] !== true) return err("postOnly must be true when present");
    return ok({ type: "NewLimit", orderId: id.value, participant, side: side as Side, price: p.value, qty: q.value, postOnly: true });
  }
  return ok({ type: type as "NewLimit" | "NewIOC" | "NewFOK", orderId: id.value, participant, side: side as Side, price: p.value, qty: q.value });
}

function num<T>(v: unknown, make: (n: number) => Result<T>): Result<T> {
  return typeof v === "number" ? make(v) : err(`expected a number, got ${JSON.stringify(v)}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
