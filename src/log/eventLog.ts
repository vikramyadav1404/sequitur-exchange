// APPEND-ONLY EVENT LOG (NDJSON: one JSON record per line).
// Record format v3 (contract, D38) - the writer always writes this: the v2 record plus a checksum,
//   {"v":3,"seq":1,"ts":1000,"command":{...},"crc":"8 hex digits"}
//   where crc = CRC-32 of the record body, i.e. of the exact line text with `,"crc":"..."` removed.
// Record format v2 (D22; still read): {"v":2,"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"participant":"P1","side":"Buy","price":100,"qty":5}}
// Record format v1 (still read): no "v" field and no "participant";
//   new orders from a v1 record get the participant LEGACY_PARTICIPANT.
// Optional fields (written only when set, so older v2 lines keep their exact bytes):
//   NewLimit "postOnly":true (D28); "stp" on any new order (D30). NewFOK has the same fields as NewIOC (D27).
//   Amend: {"type":"Amend","orderId":1,"newPrice":101,"newTotalQty":10} with at least one of the two. The quantity is the whole order, with
//     what it has filled (D87). Older logs have "newQty":3 in its place, which is what should be left (D29). So the name of the field says
//     what the number means, in every record. Never both. A version that does not know the new one refuses the log and changes nothing (D59).
//   PhaseChange (D42): {"type":"PhaseChange","to":"AuctionInput","referencePrice":100,"bandPercent":10},
//     {"type":"PhaseChange","to":"AuctionRandomClose","seed":7,"window":5}, or just "to" for the other phases.
//   {"type":"Halt"}, {"type":"Resume"}, {"type":"CancelAll","participant":"P1"} (sent by P1), and from the operator
//     {"type":"OperatorCancel","participant":"P1"} or {"type":"OperatorCancel","everybody":true}: exactly one of the two (D88).
//   {"type":"Disable","participant":"P1"} and {"type":"Enable","participant":"P1"}, both from the operator (D92).
//   ConfigSet (D33): {"type":"ConfigSet","config":{"collarTicks":5,"maxOrderQty":10,"maxAbsPosition":20,
//     "overrides":[{"participant":"P1","maxOrderQty":3,"maxAbsPosition":5}]}} - every config key optional.
//   In a v3 record also next to the command, "ts":1000,"ref":"k7Qz","command":{...}: the sender's own number for it (D59).
// Keys are always written in the same order, so the same events always give the same bytes.
// Every later format has to end its records with this checksum, too: it is how an older reader can tell a record that it
// does not know from a damaged one (D59).

import type { FileSystem } from "../storage/fs.js";
import { nodeFs } from "../storage/nodeFs.js";
import { crc32, crcOfText, crcOfTwo, hexOf } from "./crc32.js";
import {
  assertNever,
  err,
  LEGACY_PARTICIPANT,
  ok,
  orderId,
  participantId,
  price,
  qty,
  ref,
  seqNo,
  PHASE_NAMES,
  STP_MODES,
  type Command,
  type EngineCommand,
  type RiskConfig,
  type RiskLimits,
  type StpMode,
  type OrderId,
  type ParticipantId,
  type Price,
  type Result,
  type SeqNo,
  type SequencedEvent,
  type Side,
} from "../domain/types.js";

/** Version the writer puts on every record. */
const LOG_VERSION = 3;

/** Participant given to new orders read from a v1 record (they had no participant field) (D22). */
export { LEGACY_PARTICIPANT };

export interface LogWriter {
  append(event: SequencedEvent): void;
}

/** Encode one event as one v3 line (without the trailing newline): the v2-style body plus its CRC-32. */
export function encodeEvent(e: SequencedEvent): string {
  const body = encodeBody(e, LOG_VERSION);
  return `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
}

/** Encode one event as a v2 line (no checksum, no ref). Still readable; kept for compatibility tests and tools. */
export function encodeEventV2(e: SequencedEvent): string {
  return encodeBody(e, 2);
}

function encodeBody(e: SequencedEvent, v: 2 | 3): string {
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
      if (c.newTotalQty !== undefined) command["newTotalQty"] = c.newTotalQty;
      if (c.newQty !== undefined) command["newQty"] = c.newQty;
      break;
    case "ConfigSet":
      command = { type: c.type, config: encodeConfig(c.config) };
      break;
    case "PhaseChange":
      command = { type: c.type, to: c.to };
      if (c.to === "AuctionInput") Object.assign(command, { referencePrice: c.referencePrice, bandPercent: c.bandPercent });
      if (c.to === "AuctionRandomClose") Object.assign(command, { seed: c.seed, window: c.window });
      break;
    case "Halt":
    case "Resume":
      command = { type: c.type };
      break;
    case "CancelAll":
    case "Disable":
    case "Enable":
      command = { type: c.type, participant: c.participant };
      break;
    case "OperatorCancel":
      command = { type: c.type, ...(c.everybody === true ? { everybody: true } : { participant: c.participant }) };
      break;
    default:
      return assertNever(c);
  }
  return JSON.stringify({ v, seq: e.seq, ts: e.ts, ...(v === 3 && e.ref !== undefined ? { ref: e.ref } : {}), command });
}

/**
 * Where a log ends (D64): its length, and a checksum over all of its records. Records are ASCII, so the length is the same
 * in characters and in bytes.
 */
export type LogEnd = { readonly length: number; readonly sum: string };
export const EMPTY_LOG: LogEnd = { length: 0, sum: "00000000" };

/** The end of a log after one more record (its line, without the newline). */
export const afterRecord = (end: LogEnd, line: string): LogEnd => ({ length: end.length + line.length + 1, sum: hexOf(crcOfTwo(numberOf(end.sum), checksumOf(line))) });

const numberOf = (crc: string): number => parseInt(crc, 16);
/** The checksum that a record has at its end; the ones of formats v1 and v2 have none, so it is computed. */
function checksumOf(line: string): number {
  const own = CRC_SUFFIX.exec(line)?.[1];
  return own === undefined ? crcOfText(line) : numberOf(own);
}

/** The end of a log that is read record by record: `LogEnd` as numbers, so that no text is made for every record (D78). */
export class GrowingEnd {
  length = 0;
  private sum = 0;
  add(length: number, crc: number): void {
    this.length += length;
    this.sum = crcOfTwo(this.sum, crc);
  }
  addLine(line: string): void {
    this.add(line.length + 1, checksumOf(line));
  }
  end(): LogEnd {
    return { length: this.length, sum: hexOf(this.sum) };
  }
}

/** When the log file is fsync'ed (D39). Any fsync error is fatal: it is thrown, never retried. */
export type Durability = { readonly kind: "none" } | { readonly kind: "per-event" } | { readonly kind: "group" } | { readonly kind: "batch"; readonly every: number };

/**
 * Appends each event to a file through a FileSystem. Never rewrites existing lines.
 * With "per-event", an event is durable before `append` returns (so before the engine applies it).
 * "group" is the same, but commands that wait at the same moment may share one fsync (`together`, D98). None of them is confirmed before it.
 * With "batch", every `every`-th append (and `flush()`) fsyncs; a crash can lose the unsynced tail.
 * If it knows where the log ends, it writes only there: a file with another length has a second writer (D64).
 */
export class FileLogWriter implements LogWriter {
  private sinceSync = 0;
  private waits = false;
  private readonly held: string[] = []; // lines of `together` that are not in the file yet
  constructor(
    private readonly path: string,
    private readonly fs: FileSystem = nodeFs,
    private readonly durability: Durability = { kind: "none" },
    private end?: LogEnd,
    /** Gets every record with its newline (D97). */
    private readonly follower?: { add(record: string): void },
  ) {
    if (durability.kind === "batch" && (!Number.isSafeInteger(durability.every) || durability.every <= 0)) {
      throw new Error(`batch size must be a positive integer, got ${durability.every}`);
    }
  }
  append(event: SequencedEvent): void {
    const line = encodeEvent(event);
    if (this.waits) this.held.push(`${line}\n`);
    else this.fs.append(this.path, `${line}\n`, this.end?.length);
    if (this.end !== undefined) this.end = afterRecord(this.end, line);
    this.follower?.add(`${line}\n`);
    this.sinceSync++;
    if (this.waits) return;
    if (this.durability.kind === "per-event" || this.durability.kind === "group" || (this.durability.kind === "batch" && this.sinceSync >= this.durability.every)) this.flush();
  }
  /** Everything that `work` appends is one write with one fsync at its end, whatever the policy is. Only for events that nobody hears of before that. */
  together<T>(work: () => T): T {
    this.waits = true;
    try {
      return work();
    } finally {
      this.waits = false;
      this.flush();
    }
  }
  /** fsync now if anything was appended since the last fsync. */
  flush(): void {
    if (this.sinceSync === 0) return;
    if (this.held.length > 0) {
      const text = this.held.splice(0).join("");
      this.fs.append(this.path, text, this.end === undefined ? undefined : this.end.length - text.length);
    }
    this.fs.fsync(this.path);
    this.sinceSync = 0;
  }
  /** Is everything that was appended on the disk? */
  isFlushed(): boolean {
    return this.sinceSync === 0;
  }
  /** The checksum over all records so far; undefined if the writer was not told where the log ends. */
  sum(): string | undefined {
    return this.end?.sum;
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
export function createEmptyLog(path: string, fs: FileSystem = nodeFs): void {
  fs.create(path);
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

export function readLog(path: string, fs: FileSystem = nodeFs): Result<SequencedEvent[], string[]> {
  const text = fs.read(path);
  return text === undefined ? err([`no such file: ${path}`]) : parseLog(text);
}

/** Result of scanning a log for recovery: the longest valid prefix (D41). */
export type ScanResult = {
  readonly events: SequencedEvent[]; // seq 1..n, in order
  readonly validLength: number; // characters of the text that hold those events (each with its newline)
  readonly stop: string | undefined; // why the scan stopped early (undefined = the whole text is valid)
  /** It stopped at a record that is as it was written (its checksum fits), but that this reader does not know (D59). */
  readonly unknownRecord: boolean;
};

/**
 * Finds the valid prefix of a log line by line, so that nobody has to hold all of it: give `take` one line after the other until
 * it returns false. The prefix ends before the first record that is partial (no newline: a torn write), invalid (bad JSON, bad
 * checksum, bad field) or out of sequence. Records are ASCII, so its length is the same in characters and in bytes.
 */
export class LogScan implements Omit<ScanResult, "events"> {
  /** How many good records there were: 1 to `count`. */
  count = 0;
  validLength = 0;
  stop: string | undefined;
  unknownRecord = false;
  constructor(private readonly each: (event: SequencedEvent, line: string) => void) {}

  /** The next record was read in another way (src/log/quickRecord.ts), and is good. False if it is not the next one. */
  takeRead(seq: number, length: number): boolean {
    if (seq !== this.count + 1) return false;
    this.count++;
    this.validLength += length;
    return true;
  }

  /** The next line, without its newline; `undefined` for one that is no text. */
  take(line: string | undefined): boolean {
    const r = line === undefined ? err("not a record, and too long to be read") : parseEventLine(line);
    if (!r.ok || line === undefined) {
      this.unknownRecord = line !== undefined && splitCrc(line).crc === "right";
      this.stop = `record ${this.count + 1}: ${r.ok ? "" : r.error}`;
      return false;
    }
    if (r.value.seq !== this.count + 1) {
      this.stop = `record ${this.count + 1}: seq ${r.value.seq}`;
      return false;
    }
    this.count++;
    this.validLength += line.length + 1;
    this.each(r.value, line);
    return true;
  }

  /** There is something behind the last newline. */
  takeRest(): void {
    this.stop = `partial record at char ${this.validLength}`;
  }
}

/** The valid prefix of a log that is one text. `each` gets the line of every record in it. Never throws. */
export function scanLog(text: string, each: (line: string, seq: SeqNo) => void = () => {}): ScanResult {
  const events: SequencedEvent[] = [];
  const scan = new LogScan((event, line) => {
    events.push(event);
    each(line, event.seq);
  });
  for (let pos = 0; pos < text.length; ) {
    const newline = text.indexOf("\n", pos);
    if (newline === -1) {
      scan.takeRest();
      break;
    }
    if (!scan.take(text.slice(pos, newline))) break;
    pos = newline + 1;
  }
  return { events, validLength: scan.validLength, stop: scan.stop, unknownRecord: scan.unknownRecord };
}

const CRC_SUFFIX = /,"crc":"([0-9a-f]{8})"\}$/;

/** A line without the checksum at its end, and if that is the checksum of the rest. */
function splitCrc(line: string): { readonly text: string; readonly crc: "none" | "right" | "wrong" } {
  const m = CRC_SUFFIX.exec(line);
  if (m === null) return { text: line, crc: "none" };
  const text = `${line.slice(0, m.index)}}`;
  return { text, crc: crcOfText(text) === numberOf(m[1] as string) ? "right" : "wrong" };
}

/** Is this record number `seq`, as this version of the program writes it? Looks only at its beginning and its checksum. */
export const isRecord = (line: string, seq: number): boolean => line.startsWith(`{"v":${LOG_VERSION},"seq":${seq},"ts":`) && splitCrc(line).crc === "right";

export function parseEventLine(line: string): Result<SequencedEvent> {
  // v3: check the checksum on the exact text first, then read the body like a v2 record.
  const { text, crc } = splitCrc(line);
  if (crc === "wrong") return err("checksum mismatch");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err("not valid JSON");
  }
  if (!isObject(raw)) return err("record is not an object");
  const version = raw["v"] === undefined ? 1 : raw["v"];
  if (version !== 1 && version !== 2 && version !== 3) return err(`unsupported log version ${JSON.stringify(raw["v"])}`);
  if (version === 3 && crc === "none") return err('v3 records end with a "crc" field');
  if (version !== 3 && crc === "right") return err(`v${version} records have no "crc" field`);
  if (version === 1 && "v" in raw) return err("v1 records have no \"v\" field");
  const keys = version === 1 ? ["seq", "ts", "command"] : ["v", "seq", "ts", "command"];
  const extra = Object.keys(raw).filter((k) => !keys.includes(k) && !(version === 3 && k === "ref"));
  if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);
  const missing = keys.filter((k) => !(k in raw));
  if (missing.length > 0) return err(`missing field(s): ${missing.join(", ")}`);

  const seq = typeof raw["seq"] === "number" ? seqNo(raw["seq"]) : err("seq must be a number");
  if (!seq.ok) return seq;
  if (seq.value === 0) return err("seq must start at 1");
  const ts = raw["ts"];
  if (typeof ts !== "number" || !Number.isSafeInteger(ts)) return err("ts must be an integer");
  const own = "ref" in raw ? ref(raw["ref"]) : ok(undefined);
  if (!own.ok) return own;
  const command = parseCommand(raw["command"], version === 1 ? 1 : 2); // v3 commands are the same as v2
  if (!command.ok) return err(`command: ${command.error}`);
  return ok({ seq: seq.value, ts, ...(own.value === undefined ? {} : { ref: own.value }), command: command.value });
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
export function parseCommand(raw: unknown, version: 1 | 2 = 2): Result<EngineCommand> {
  if (!isObject(raw)) return err("not an object");
  const type = raw["type"];
  if (type === "ConfigSet" && version !== 1) return parseConfigSet(raw);
  if (type === "PhaseChange" && version !== 1) return parsePhaseChange(raw);
  if ((type === "Halt" || type === "Resume") && version !== 1) return only(raw, ["type"]) ?? ok({ type });
  if ((type === "CancelAll" || type === "OperatorCancel") && version !== 1) return parseMassCancel(raw, type);
  if ((type === "Disable" || type === "Enable") && version !== 1) return parseAbout(raw, type);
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
      : { NewLimit: ["postOnly", "stp"], NewIOC: ["stp"], NewMarket: ["stp"], NewFOK: ["stp"], Amend: ["newPrice", "newTotalQty", "newQty"] };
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
    const pr = parseParticipant(raw["participant"]);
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

/** D42: {"type":"PhaseChange","to":...} plus referencePrice+bandPercent (AuctionInput) or seed+window (AuctionRandomClose). */
function parsePhaseChange(raw: Record<string, unknown>): Result<EngineCommand> {
  const to = raw["to"];
  if (typeof to !== "string" || !(PHASE_NAMES as readonly string[]).includes(to)) return err(`to must be one of ${PHASE_NAMES.join(", ")}`);
  const wrong = only(raw, ["type", "to", ...(to === "AuctionInput" ? ["referencePrice", "bandPercent"] : to === "AuctionRandomClose" ? ["seed", "window"] : [])]);
  if (wrong !== undefined) return wrong;
  if (to === "AuctionInput") {
    const p = num(raw["referencePrice"], price);
    if (!p.ok) return p;
    const b = raw["bandPercent"];
    if (typeof b !== "number" || !Number.isSafeInteger(b) || b < 1 || b > 100) return err("bandPercent must be an integer from 1 to 100");
    return ok({ type: "PhaseChange", to, referencePrice: p.value, bandPercent: b });
  }
  if (to === "AuctionRandomClose") {
    const seed = raw["seed"];
    if (typeof seed !== "number" || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) return err("seed must be an integer from 0 to 4294967295");
    const w = positive(raw["window"], "window");
    if (!w.ok) return w;
    return ok({ type: "PhaseChange", to, seed, window: w.value });
  }
  return ok({ type: "PhaseChange", to } as EngineCommand);
}

/** D88. Whose orders are cancelled is never left open: a CancelAll has a participant, and an OperatorCancel has one or says "everybody". */
function parseMassCancel(raw: Record<string, unknown>, type: "CancelAll" | "OperatorCancel"): Result<EngineCommand> {
  if (type === "OperatorCancel" && "everybody" in raw) {
    const wrong = only(raw, ["type", "everybody"]);
    if (wrong !== undefined) return wrong;
    return raw["everybody"] === true ? ok({ type, everybody: true }) : err("everybody must be true when present");
  }
  if (type === "OperatorCancel" && !("participant" in raw)) return err("OperatorCancel needs a participant, or everybody: true");
  return parseAbout(raw, type);
}

/** A command that is about one participant, and nothing else. */
function parseAbout(raw: Record<string, unknown>, type: "CancelAll" | "OperatorCancel" | "Disable" | "Enable"): Result<EngineCommand> {
  const wrong = only(raw, ["type", "participant"]);
  if (wrong !== undefined) return wrong;
  const who = parseParticipant(raw["participant"]);
  return who.ok ? ok({ type, participant: who.value }) : who;
}

/** An error if `raw` has any other fields than these, or not all of them. */
function only(raw: Record<string, unknown>, fields: readonly string[]): Result<never> | undefined {
  const extra = Object.keys(raw).filter((k) => !fields.includes(k));
  if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);
  const missing = fields.filter((k) => !(k in raw));
  return missing.length > 0 ? err(`missing field(s): ${missing.join(", ")}`) : undefined;
}

const parseParticipant = (v: unknown): Result<ParticipantId> => (typeof v === "string" ? participantId(v) : err("participant must be a string"));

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

function parseConfig(raw: unknown): Result<RiskConfig> {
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
      const who = parseParticipant(o["participant"]);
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
  const field = "newTotalQty" in raw ? "newTotalQty" : "newQty";
  if (field === "newTotalQty" && "newQty" in raw) return err("Amend has newTotalQty or newQty, not both");
  if (!("newPrice" in raw) && !(field in raw)) return err("Amend needs newPrice or newTotalQty");
  let change: { newPrice?: Price } = {};
  if ("newPrice" in raw) {
    const p = num(raw["newPrice"], price);
    if (!p.ok) return p;
    change = { newPrice: p.value };
  }
  if (!(field in raw)) return ok({ type: "Amend", orderId: id, ...change });
  const q = num(raw[field], qty);
  if (!q.ok) return q;
  return ok({ type: "Amend", orderId: id, ...change, ...(field === "newTotalQty" ? { newTotalQty: q.value } : { newQty: q.value }) });
}

function num<T>(v: unknown, make: (n: number) => Result<T>): Result<T> {
  return typeof v === "number" ? make(v) : err(`expected a number, got ${JSON.stringify(v)}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
