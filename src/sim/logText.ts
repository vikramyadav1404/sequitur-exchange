// RANDOM LOG TEXTS (D54): what the TypeScript and the OCaml engine are compared on. One seed gives one log with
// every command type, small or very large numbers, and records in the versions the reader knows (v1, v2, v3).
// Some are spelled in a way our own writer never uses, and half of the logs are damaged somewhere. Both engines
// must read the same events from it, stop at the same byte and end in the same state.

import { assertNever, price, qty, type EngineCommand, type Price, type Qty, type RiskLimits, type SeqNo, type SequencedEvent } from "../domain/types.js";
import { crc32 } from "../log/crc32.js";
import { encodeEventV2 } from "../log/eventLog.js";
import { CommandSource, valid } from "./commands.js";
import { Rand } from "./rand.js";

type Version = 1 | 2 | 3;

/** Values that are often read in a wrong way. Some of them are not even JSON. */
const ODD_VALUES = [
  "0", "-0", "-1", "1.5", "1.0", "1e0", "1e2", "01", "+1", ".5", "1.", "0x1", "1e400", "NaN", "Infinity", "9007199254740991", "9007199254740992", "9007199254740991.4", "99999999999999999999",
  "null", "true", "false", '""', '"1"', '"Buy"', '"buy"', '"P1"', '" P1"', '"P\\u0031"', '"\\ud83d"', '"P1\\n"', '"P\t1"', "'P1'", "P1", "[]", "[1]", "{}", "/**/1", "1/**/", "",
];

/** Most lots that one command from CommandSource brings. */
const MOST_LOTS = 20;
/** The highest price from CommandSource is 105, so prices stay below 2^53 with this factor. */
const PRICE_SCALES = [1, 1, 1, 7, 85_000_000_000_000];

/** `n` commands of every type; the same seed always gives the same list. */
export function randomCommands(seed: number, n: number): EngineCommand[] {
  const rand = new Rand(seed);
  const source = new CommandSource(rand);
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
      return { ...c, ...(c.newPrice === undefined ? {} : { newPrice: px(c.newPrice) }), ...(c.newQty === undefined ? {} : { newQty: q(c.newQty) }) };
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
    case "PhaseChange":
      return c.to === "AuctionInput" ? { ...c, referencePrice: px(c.referencePrice) } : c;
    default:
      return assertNever(c);
  }
}

/** The log of `commands`, as `seed` decides: versions, spelling and damage. */
export function randomLog(seed: number, commands: readonly EngineCommand[]): string {
  const rand = new Rand(seed ^ 0x5eed);
  const versions = rand.pick<readonly Version[]>([[3], [2], [1, 2, 3]]);
  const odd = rand.pick([0, 0, 20]); // percent of records that are spelled in an unusual way
  const lines = commands.map((command, i) => {
    const event = { seq: (i + 1) as SeqNo, ts: 1000 + i, command };
    const wanted = rand.pick(versions);
    const version = wanted === 1 && !existedInV1(command) ? 2 : wanted;
    const record = plainRecord(event, version);
    const body = rand.chance(odd) ? respell(record, rand) : JSON.stringify(record);
    return version === 3 ? withChecksum(body) : body;
  });
  const text = lines.map((l) => l + "\n").join("");
  return rand.chance(50) ? damage(text, rand) : text;
}

const existedInV1 = (c: EngineCommand): boolean => c.type === "NewLimit" || c.type === "NewMarket" || c.type === "NewIOC" || c.type === "Cancel";

/** The record as a plain object. A v1 record has no version, participant or optional fields. */
function plainRecord(event: SequencedEvent, version: Version): Record<string, unknown> {
  const v2 = JSON.parse(encodeEventV2(event)) as { seq: number; ts: number; command: Record<string, unknown> };
  if (version !== 1) return { ...v2, v: version };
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

type Damage = "cut" | "flip" | "value" | "twice" | "drop" | "repeat" | "swap" | "blank" | "extra";
const DAMAGE: readonly Damage[] = ["cut", "flip", "value", "value", "value", "twice", "drop", "repeat", "swap", "blank", "extra"];

/** Change one thing somewhere in the log. */
function damage(text: string, rand: Rand): string {
  const lines = text.split("\n").slice(0, -1);
  const at = rand.int(0, lines.length - 1);
  const line = lines[at] as string;
  const replace = (...by: string[]) => [...lines.slice(0, at), ...by, ...lines.slice(at + 1)].map((l) => l + "\n").join("");
  const kind = rand.pick(DAMAGE);
  switch (kind) {
    case "cut":
      return text.slice(0, rand.int(0, text.length));
    case "flip": {
      const i = rand.int(0, line.length - 1);
      return replace(line.slice(0, i) + String.fromCharCode(line.charCodeAt(i) ^ (1 << rand.int(0, 6))) + line.slice(i + 1));
    }
    case "value":
    case "twice": {
      // A wrong value, or a field that is written twice. The checksum is made right again, so that the reader
      // has to find the problem itself.
      const body = line.replace(/,"crc":"[0-9a-f]{8}"\}$/, "}");
      const fields = [...body.matchAll(/("[^"]+")\s*:\s*("[^"]*"|[-\d.eE+]+|true)/g)];
      const field = rand.pick(fields);
      const value = rand.pick(ODD_VALUES);
      const [whole, name = "", old = ""] = field;
      const changed = kind === "value" ? `${name}:${value}` : rand.pick([`${name}:${value},${whole}`, `${whole},${name}:${value}`, `${whole},${name}:${old}`]);
      const changedBody = body.slice(0, field.index) + changed + body.slice(field.index + whole.length);
      return replace(body === line ? changedBody : withChecksum(changedBody));
    }
    case "drop":
      return replace();
    case "repeat":
      return replace(line, line);
    case "swap":
      return replace(lines[at + 1] ?? line, line);
    case "blank":
      return replace(rand.pick(["", " ", "\t"]), line);
    case "extra":
      return replace(line + rand.pick([" ", ",", "}", "{}", "\r", "\u00a0", "\ufeff"]));
    default:
      return assertNever(kind);
  }
}
