// APPEND-ONLY EVENT LOG (NDJSON: one JSON record per line).
// Record format v2 (contract, D22) - the writer always writes this:
//   {"v":2,"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"participant":"P1","side":"Buy","price":100,"qty":5}}
// Record format v1 (still read, never written): no "v" field and no "participant";
//   new orders from a v1 record get the participant LEGACY_PARTICIPANT.
// Optional fields (written only when set, so older v2 lines keep their exact bytes):
//   NewLimit "postOnly":true (D28); "stp" on any new order (D30). NewFOK has the same fields as NewIOC (D27).
//   Amend (D29): {"type":"Amend","orderId":1,"newPrice":101,"newQty":3} with at least one of the two.
//   ConfigSet (D33): {"type":"ConfigSet","config":{"collarTicks":5,"maxOrderQty":10,"maxAbsPosition":20,
//     "overrides":[{"participant":"P1","maxOrderQty":3,"maxAbsPosition":5}]}} - every config key optional.
// Keys are always written in the same order, so the same events always give the same bytes.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  assertNever,
  err,
  LEGACY_PARTICIPANT,
  ok,
  orderId,
  participantId,
  price,
  qty,
  seqNo,
  STP_MODES,
  type Command,
  type EngineCommand,
  type RiskConfig,
  type RiskLimits,
  type StpMode,
  type OrderId,
  type ParticipantId,
  type Price,
  type Qty,
  type Result,
  type SequencedEvent,
  type Side,
} from "../domain/types.js";

/** Version the writer puts on every record. */
export const LOG_VERSION = 2;

/** Participant given to new orders read from a v1 record (they had no participant field) (D22). */
export { LEGACY_PARTICIPANT };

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
      if (c.stp !== undefined) command["stp"] = c.stp;
      break;
    case "NewIOC":
    case "NewFOK":
      command = { type: c.type, orderId: c.orderId, participant: c.participant, side: c.side, price: c.price, qty: c.qty };
      if (c.stp !== undefined) command["stp"] = c.stp;
      break;
    case "NewMarket":
      command = { type: c.type, orderId: c.orderId, participant: c.participant, side: c.side, qty: c.qty };
      if (c.stp !== undefined) command["stp"] = c.stp;
      break;
    case "Cancel":
      command = { type: c.type, orderId: c.orderId };
      break;
    case "Amend":
      command = { type: c.type, orderId: c.orderId };
      if (c.newPrice !== undefined) command["newPrice"] = c.newPrice;
      if (c.newQty !== undefined) command["newQty"] = c.newQty;
      break;
    case "ConfigSet":
      command = { type: c.type, config: encodeConfig(c.config) };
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

/** Config keys in their fixed order; only keys that are set are written. */
function encodeConfig(c: RiskConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (c.collarTicks !== undefined) out["collarTicks"] = c.collarTicks;
  if (c.maxOrderQty !== undefined) out["maxOrderQty"] = c.maxOrderQty;
  if (c.maxAbsPosition !== undefined) out["maxAbsPosition"] = c.maxAbsPosition;
  if (c.overrides !== undefined) {
    out["overrides"] = c.overrides.map((o) => {
      const e: Record<string, unknown> = { participant: o.participant };
      if (o.maxOrderQty !== undefined) e["maxOrderQty"] = o.maxOrderQty;
      if (o.maxAbsPosition !== undefined) e["maxAbsPosition"] = o.maxAbsPosition;
      return e;
    });
  }
  return out;
}

/** Parse one command object. `version` decides whether new orders carry a participant (v2) or not (v1). */
export function parseCommand(raw: unknown, version: 1 | 2 = LOG_VERSION): Result<EngineCommand> {
  if (!isObject(raw)) return err("not an object");
  const type = raw["type"];
  if (type === "ConfigSet" && version !== 1) return parseConfigSet(raw);
  const who = version === 1 ? [] : ["participant"];
  const allowed: Record<string, readonly string[]> = {
    NewLimit: ["type", "orderId", ...who, "side", "price", "qty"],
    NewIOC: ["type", "orderId", ...who, "side", "price", "qty"],
    NewMarket: ["type", "orderId", ...who, "side", "qty"],
    Cancel: ["type", "orderId"],
    ...(version === 1 ? {} : { NewFOK: ["type", "orderId", "participant", "side", "price", "qty"], Amend: ["type", "orderId"] }),
  };
  // Fields that may be left out. They only exist in v2.
  const optional: Record<string, readonly string[]> =
    version === 1
      ? {}
      : { NewLimit: ["postOnly", "stp"], NewIOC: ["stp"], NewMarket: ["stp"], NewFOK: ["stp"], Amend: ["newPrice", "newQty"] };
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
  if (type === "Amend") return parseAmend(raw, id.value);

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
  let stp: { stp?: StpMode } = {};
  if ("stp" in raw) {
    const mode = raw["stp"];
    if (typeof mode !== "string" || !(STP_MODES as readonly string[]).includes(mode)) return err(`stp must be one of ${STP_MODES.join(", ")}`);
    stp = { stp: mode as StpMode };
  }
  if (type === "NewMarket") return ok({ type: "NewMarket", orderId: id.value, participant, side: side as Side, qty: q.value, ...stp });

  const p = num(raw["price"], price);
  if (!p.ok) return p;
  const base = { orderId: id.value, participant, side: side as Side, price: p.value, qty: q.value };
  if (type === "NewLimit" && "postOnly" in raw) {
    if (raw["postOnly"] !== true) return err("postOnly must be true when present");
    return ok({ type: "NewLimit", ...base, postOnly: true, ...stp });
  }
  return ok({ type: type as "NewLimit" | "NewIOC" | "NewFOK", ...base, ...stp });
}

function parseConfigSet(raw: Record<string, unknown>): Result<EngineCommand> {
  const extra = Object.keys(raw).filter((k) => k !== "type" && k !== "config");
  if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);
  const c = parseConfig(raw["config"]);
  return c.ok ? ok({ type: "ConfigSet", config: c.value }) : err(`config: ${c.error}`);
}

/** A config value: a positive safe integer. */
function positive(v: unknown, name: string): Result<number> {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? ok(v) : err(`${name} must be a positive integer`);
}

function parseLimits(raw: Record<string, unknown>): Result<RiskLimits> {
  let out: RiskLimits = {};
  for (const k of ["maxOrderQty", "maxAbsPosition"] as const) {
    if (!(k in raw)) continue;
    const v = positive(raw[k], k);
    if (!v.ok) return v;
    out = { ...out, [k]: v.value };
  }
  return ok(out);
}

export function parseConfig(raw: unknown): Result<RiskConfig> {
  if (!isObject(raw)) return err("not an object");
  const extra = Object.keys(raw).filter((k) => !["collarTicks", "maxOrderQty", "maxAbsPosition", "overrides"].includes(k));
  if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);
  const limits = parseLimits(raw);
  if (!limits.ok) return limits;
  let config: RiskConfig = limits.value;
  if ("collarTicks" in raw) {
    const v = positive(raw["collarTicks"], "collarTicks");
    if (!v.ok) return v;
    config = { collarTicks: v.value, ...config };
  }
  if ("overrides" in raw) {
    const list = raw["overrides"];
    if (!Array.isArray(list)) return err("overrides must be an array");
    const seen = new Set<string>();
    const overrides: ({ participant: ParticipantId } & RiskLimits)[] = [];
    for (const [i, o] of list.entries()) {
      if (!isObject(o)) return err(`overrides[${i}] is not an object`);
      const bad = Object.keys(o).filter((k) => !["participant", "maxOrderQty", "maxAbsPosition"].includes(k));
      if (bad.length > 0) return err(`overrides[${i}]: unexpected field(s): ${bad.join(", ")}`);
      const w = o["participant"];
      const who = typeof w === "string" ? participantId(w) : err("participant must be a string");
      if (!who.ok) return err(`overrides[${i}]: ${who.error}`);
      if (seen.has(who.value)) return err(`overrides[${i}]: participant ${who.value} listed twice`);
      seen.add(who.value);
      const l = parseLimits(o);
      if (!l.ok) return err(`overrides[${i}]: ${l.error}`);
      overrides.push({ participant: who.value, ...l.value });
    }
    config = { ...config, overrides };
  }
  return ok(config);
}

function parseAmend(raw: Record<string, unknown>, id: OrderId): Result<Command> {
  if (!("newPrice" in raw) && !("newQty" in raw)) return err("Amend needs newPrice or newQty");
  let change: { newPrice?: Price; newQty?: Qty } = {};
  if ("newPrice" in raw) {
    const p = num(raw["newPrice"], price);
    if (!p.ok) return p;
    change = { newPrice: p.value };
  }
  if ("newQty" in raw) {
    const q = num(raw["newQty"], qty);
    if (!q.ok) return q;
    change = { ...change, newQty: q.value };
  }
  return ok({ type: "Amend", orderId: id, ...change });
}

function num<T>(v: unknown, make: (n: number) => Result<T>): Result<T> {
  return typeof v === "number" ? make(v) : err(`expected a number, got ${JSON.stringify(v)}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
