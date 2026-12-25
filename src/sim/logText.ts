// RANDOM LOG TEXTS (D54): what the TypeScript and the OCaml engine are compared on. One seed gives one log with
// every command type, small or very large numbers, and records in the versions the reader knows (v1, v2, v3), some with
// a ref. Some are spelled in a way our own writer never uses, and half of the logs are damaged somewhere. Both engines
// must read the same events from it, stop at the same byte and end in the same state.

import { assertNever, price, qty, ref, type EngineCommand, type Price, type Qty, type Ref, type RiskLimits, type SeqNo, type SequencedEvent } from "../domain/types.js";
import { crc32 } from "../log/crc32.js";
import { encodeEventV2 } from "../log/eventLog.js";
import { CommandSource, valid } from "./commands.js";
import { Rand } from "./rand.js";

type Version = 1 | 2 | 3;

/** Values that are often read in a wrong way. Some of them are not even JSON. */
export const ODD_VALUES = [
  "0", "-0", "-1", "1.5", "1.0", "1e0", "1e2", "01", "+1", ".5", "1.", "0x1", "1e400", "NaN", "Infinity", "9007199254740991", "9007199254740992", "9007199254740991.4", "99999999999999999999",
  "null", "true", "false", '""', '"1"', '"Buy"', '"buy"', '"P1"', '" P1"', '"P\\u0031"', '"\\ud83d"', '"P1\\n"', '"P\t1"', "'P1'", "P1", "[]", "[1]", "{}", "/**/1", "1/**/", "",
  '"P.1"', '"P_-1"', `"${"P".repeat(32)}"`, `"${"P".repeat(33)}"`,
];

/** Most lots that one command from CommandSource brings. */
const MOST_LOTS = 20;
/** The highest price from CommandSource is 105, so prices stay below 2^53 with this factor. */
const PRICE_SCALES = [1, 1, 1, 7, 85_000_000_000_000];

/** `n` commands of every type; the same seed always gives the same list. `whole` and `stops`: as in src/sim/commands.ts. */
export function randomCommands(seed: number, n: number, whole = false, stops = false): EngineCommand[] {
  const rand = new Rand(seed);
  const source = new CommandSource(rand, whole, stops);
  const ticks = rand.pick(PRICE_SCALES);
  // With the largest factor even the sum of all lots stays exact: totals above 2^53 - 1 are rounded here (D54).
  const lots = rand.pick([1, 1, 1, 3, Math.floor(Number.MAX_SAFE_INTEGER / (MOST_LOTS * Math.max(1, n)))]);
  return Array.from({ length: n }, () => scaled(source.next(), ticks, lots));
}

/** The same command with every price times `ticks` and every number of lots times `lots`. */
function scaled(c: EngineCommand, ticks: number, lots: number): EngineCommand {
  const px = (p: Price): Price => valid(price(p * ticks));
  const q = (n: Qty): Qty => valid(qty(n * lots));
  const limits = (l: RiskLimits): RiskLimits => ({
    ...(l.maxOrderQty === undefined ? {} : { maxOrderQty: l.maxOrderQty * lots }),
    ...(l.maxAbsPosition === undefined ? {} : { maxAbsPosition: l.maxAbsPosition * lots }),
  });
  switch (c.type) {
    case "NewLimit":
    case "NewIOC":
    case "NewFOK":
      return { ...c, price: px(c.price), qty: q(c.qty) };
    case "NewMarket":
      return { ...c, qty: q(c.qty) };
    case "Cancel":
      return c;
    case "Amend":
      return {
        type: c.type,
        orderId: c.orderId,
        ...(c.newPrice === undefined ? {} : { newPrice: px(c.newPrice) }),
        ...(c.newTotalQty !== undefined ? { newTotalQty: q(c.newTotalQty) } : c.newQty === undefined ? {} : { newQty: q(c.newQty) }),
      };
    case "ConfigSet": {
      const { collarTicks, overrides } = c.config;
      return {
        type: c.type,
        config: {
          ...(collarTicks === undefined ? {} : { collarTicks: collarTicks * ticks }),
          ...limits(c.config),
          ...(overrides === undefined ? {} : { overrides: overrides.map((o) => ({ participant: o.participant, ...limits(o) })) }),
        },
      };
    }
    case "CancelAll":
    case "OperatorCancel":
    case "Halt":
    case "Resume":
    case "Disable":
    case "Enable":
      return c;
    case "PhaseChange":
      return c.to === "AuctionInput" ? { ...c, referencePrice: px(c.referencePrice) } : c;
    default:
      return assertNever(c);
  }
}

/** The text of one seed: a valid log of `commands`, and in half of the cases one thing in it is damaged. */
export function randomLog(seed: number, commands: readonly EngineCommand[]): string {
  const rand = new Rand(seed ^ 0x5eed);
  const text = writeLog(commands, rand);
  if (rand.chance(50)) return text;
  return damageLog(text, rand.weighted(DAMAGES.map((kind) => [kind === "value" ? 3 : 1, kind] as const)), rand);
}

/** A valid log: records of one version or of all, in some logs a few of them spelled in an unusual way. */
export function writeLog(commands: readonly EngineCommand[], rand: Rand): string {
  const versions = rand.pick<readonly Version[]>([[3], [2], [1, 2, 3]]);
  const unusual = rand.pick([0, 0, 20]); // percent of the records
  const withRef = rand.pick([0, 0, 50]); // percent of the v3 records
  const lines = commands.map((command, i) => {
    const wanted = rand.pick(versions);
    const version = wanted === 1 && !existedInV1(command) ? 2 : wanted;
    const own = version === 3 && rand.chance(withRef) ? { ref: randomRef(rand) } : {};
    const record = plainRecord({ seq: (i + 1) as SeqNo, ts: 1000 + i, ...own, command }, version);
    const body = rand.chance(unusual) ? respell(record, rand) : JSON.stringify(record);
    return version === 3 ? withChecksum(body) : body;
  });
  return lines.map((l) => l + "\n").join("");
}

const existedInV1 = (c: EngineCommand): boolean => ["NewLimit", "NewMarket", "NewIOC", "Cancel"].includes(c.type);

/** A ref of any length and with any character that is allowed. */
function randomRef(rand: Rand): Ref {
  const letters = [..."abcxyzABCXYZ0189_-"];
  return valid(ref(Array.from({ length: rand.pick([1, 32, rand.int(1, 32)]) }, () => rand.pick(letters)).join("")));
}

/** The record as a plain object. A v1 record has no version, participant or optional fields. Only v3 knows refs. */
function plainRecord(event: SequencedEvent, version: Version): Record<string, unknown> {
  const v2 = JSON.parse(encodeEventV2(event)) as { seq: number; ts: number; command: Record<string, unknown> };
  if (version === 3) return { v: version, seq: v2.seq, ts: v2.ts, ...(event.ref === undefined ? {} : { ref: event.ref }), command: v2.command };
  if (version === 2) return v2;
  const { participant: _participant, stp: _stp, postOnly: _postOnly, ...command } = v2.command;
  return { seq: v2.seq, ts: v2.ts, command };
}

/** A v3 line: the body plus the CRC-32 of its exact text. */
const withChecksum = (body: string): string => `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;

/** The same JSON value written in another way: other key order, spaces, 1.0 or 10e-1 for 1, escaped letters. */
function respell(value: unknown, rand: Rand): string {
  const gap = (): string => rand.pick(["", "", " ", "\t"]);
  const list = (open: string, items: readonly string[], close: string) => `${open}${gap()}${items.join(`${gap()},${gap()}`)}${gap()}${close}`;
  if (typeof value === "number") return rand.pick([`${value}`, `${value}.0`, `${value}e0`, `${value}.00E+0`, `${value * 10}e-1`]);
  if (typeof value === "string") {
    const escaped = [...value].map((c) => (rand.chance(20) ? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}` : c));
    return `"${escaped.join("")}"`;
  }
  if (Array.isArray(value)) return list("[", value.map((v) => respell(v, rand)), "]");
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value).map(([k, v]) => `${respell(k, rand)}${gap()}:${gap()}${respell(v, rand)}`);
    const at = rand.int(0, fields.length);
    return list("{", [...fields.slice(at), ...fields.slice(0, at)], "}");
  }
  return JSON.stringify(value);
}

/**
 * cut: the text ends somewhere. flip: one bit of one character. value: a field gets an odd value. twice: a field is
 * written twice. drop, repeat, swap: whole records. blank: an empty line. extra: something behind a record.
 */
const DAMAGES = ["cut", "flip", "value", "twice", "drop", "repeat", "swap", "blank", "extra"] as const;
export type Damage = (typeof DAMAGES)[number];

/** Change one thing somewhere in the log. */
export function damageLog(text: string, kind: Damage, rand: Rand): string {
  const lines = text.split("\n").slice(0, -1);
  const at = rand.int(0, lines.length - 1);
  const line = lines[at] as string;
  /** The log with other lines in place of `count` lines from `at` on. */
  const replace = (by: readonly string[], count = 1) => [...lines.slice(0, at), ...by, ...lines.slice(at + count)].map((l) => l + "\n").join("");
  switch (kind) {
    case "cut":
      return text.slice(0, rand.int(0, text.length - 1));
    case "flip": {
      const i = rand.int(0, line.length - 1);
      const flipped = String.fromCharCode(line.charCodeAt(i) ^ (1 << rand.int(0, 6)));
      return replace([line.slice(0, i) + flipped + line.slice(i + 1)]);
    }
    case "value":
      return replace([changeField(line, rand, (name, _value, odd) => `${name}:${odd}`)]);
    case "twice":
      return replace([
        changeField(line, rand, (name, value, odd) => rand.pick([`${name}:${odd},${name}:${value}`, `${name}:${value},${name}:${odd}`, `${name}:${value},${name}:${value}`])),
      ]);
    case "drop":
      return replace([]);
    case "repeat":
      return replace([line, line]);
    case "swap":
      return replace(lines.slice(at, at + 2).reverse(), 2);
    case "blank":
      return replace([rand.pick(["", " ", "\t"]), line]);
    case "extra":
      return replace([line + rand.pick([" ", ",", "}", "{}", "\r", "\u00a0", "\ufeff"])]);
    default:
      return assertNever(kind);
  }
}

/** Rewrite one field of a record. The checksum is made right again, so the reader has to see the problem itself. */
function changeField(line: string, rand: Rand, change: (name: string, value: string, odd: string) => string): string {
  const body = line.replace(/,"crc":"[0-9a-f]{8}"\}$/, "}");
  const field = rand.pick([...body.matchAll(/("[^"]+")\s*:\s*("[^"]*"|[-\d.eE+]+|true)/g)]);
  const [whole, name = "", value = ""] = field;
  const changed = body.slice(0, field.index) + change(name, value, rand.pick(ODD_VALUES)) + body.slice(field.index + whole.length);
  return body === line ? changed : withChecksum(changed);
}
