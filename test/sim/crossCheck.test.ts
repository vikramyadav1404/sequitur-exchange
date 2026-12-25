// The random logs that both engines are compared on, and the comparison itself (D54). The OCaml engine needs
// OCaml, so it takes part in `npm run ocaml:diff`, not here. Here a changed TypeScript engine plays the other one.

import { describe, expect, it } from "vitest";
import { initialState, stepInPlace } from "../../src/engine/engine.js";
import { encodeEvent, encodeEventV2, parseEventLine, scanLog } from "../../src/log/eventLog.js";
import { canonicalReplay } from "../../src/replay/canonical.js";
import { limitsFor } from "../../src/risk/riskGate.js";
import { checkAmends, checkHalts, checkMix, checkSeed, compareReplays, firstDifference, plainLog } from "../../src/sim/crossCheck.js";
import { damageLog, ODD_VALUES, randomCommands, randomLog, writeLog, type Damage } from "../../src/sim/logText.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { marketMix } from "../../src/sim/marketMix.js";
import { Rand } from "../../src/sim/rand.js";
import { isNewOrder, LEGACY_PARTICIPANT, participantId, price, ref, type EngineCommand, type SeqNo } from "../../src/domain/types.js";
import { amend, buy, cancel, fokBuy, iocSell, marketBuy, must, postBuy, sell, withStp } from "../support/builders.js";

const seeds = Array.from({ length: 300 }, (_, i) => i + 1);
// Functions, so that every test makes its own: Stryker then sees which tests use the generators.
const allCommands = () => seeds.map((seed) => randomCommands(seed, 40, false, seed % 3 === 0));
const allLogs = () => allCommands().map((commands, i) => randomLog(i + 1, commands));

const TICK_FACTORS = [85_000_000_000_000, 7, 1];
const LOT_FACTORS = [Math.floor(Number.MAX_SAFE_INTEGER / (20 * 40)), 3, 1]; // 20 lots at most in each of 40 commands

type Numbers = { readonly prices: number[]; readonly ticks: number[]; readonly lots: number[]; readonly orderLimits: number[]; readonly positionLimits: number[] };
/** Every price, collar, quantity and risk limit in the commands. */
function numbersIn(commands: readonly EngineCommand[]): Numbers {
  const text = JSON.stringify(commands);
  const all = (names: string) => [...text.matchAll(new RegExp(`"(?:${names})":(\\d+)`, "g"))].map((m) => Number(m[1]));
  return { prices: all("price|newPrice|referencePrice"), ticks: all("collarTicks"), lots: all("qty|newQty"), orderLimits: all("maxOrderQty"), positionLimits: all("maxAbsPosition") };
}

/** A command as a v1 record keeps it: no participant, no self-match mode, no post-only. */
function inV1(c: EngineCommand): EngineCommand {
  if (!isNewOrder(c)) return c;
  const { stp: _stp, ...rest } = c;
  if (rest.type !== "NewLimit") return { ...rest, participant: LEGACY_PARTICIPANT };
  const { postOnly: _postOnly, ...limit } = rest;
  return { ...limit, participant: LEGACY_PARTICIPANT };
}

describe("the other mix of commands", () => {
  const mixes = () => seeds.slice(0, 100).map((seed) => marketMix(seed, 200));

  it("the same seed gives the same commands, and many of its limits are below what somebody already has", () => {
    expect(marketMix(5, 200)).toEqual(mixes()[4]);
    expect(new Set(mixes().map((c) => JSON.stringify(c))).size).toBe(100);
    expect(new Set(mixes().flat().map((c) => c.type))).toEqual(new Set(["NewLimit", "NewMarket", "NewIOC", "NewFOK", "Cancel", "Amend", "ConfigSet", "PhaseChange"]));
    const lowered = mixes().filter((commands) => {
      let state = initialState();
      return commands.some((command, i) => {
        state = stepInPlace(state, { seq: (i + 1) as SeqNo, ts: 0, command }).state;
        const { risk } = state;
        return [...risk.positions].some(([who, lots]) => Math.abs(lots) > (limitsFor(risk.config, who).maxAbsPosition ?? Infinity));
      });
    });
    expect(lowered.length).toBeGreaterThan(50);
  });

  it("a mistake of the other engine is found in it, too", () => {
    expect(checkMix(3, 60, canonicalReplay)).toBeUndefined();
    const wrong = (text: string, every: number) => canonicalReplay(text, every).replace(/"reason":"risk: position limit"/g, '"reason":"none"');
    const found = seeds.slice(0, 40).flatMap((seed) => checkMix(seed, 60, wrong) ?? []);
    expect(found.length).toBeGreaterThan(5);
    expect(Math.min(...found.map((r) => r.commands?.length ?? Infinity))).toBeLessThanOrEqual(2);
  });
});

describe("orders that are changed while they are filled", () => {
  it("the same seed gives the same commands, and most logs have an order that is changed after a fill and one that is ended by its amend", () => {
    expect(amendMix(5, 200)).toEqual(amendMix(5, 200));
    const texts = seeds.slice(0, 100).map((seed) => canonicalReplay(plainLog(amendMix(seed, 200)), 200));
    expect(texts.filter((t) => /"filled":[1-9]/.test(t)).length).toBeGreaterThan(80);
    expect(texts.filter((t) => t.includes('"byAmend":true')).length).toBeGreaterThan(50);
    for (const type of ["price|newPrice", "newTotalQty", "newQty"]) expect(seeds.some((seed) => new RegExp(`"(?:${type})":`).test(JSON.stringify(amendMix(seed, 50))))).toBe(true);
  });

  it("a difference is found, with a short list of commands that shows it", () => {
    expect(checkAmends(3, 60, canonicalReplay)).toBeUndefined();
    // Another engine that forgets what was filled before the amend.
    const wrong = (text: string, every: number) => canonicalReplay(text, every).replace(/"filled":[1-9]\d*/g, '"filled":0');
    const found = seeds.slice(0, 40).flatMap((seed) => checkAmends(seed, 60, wrong) ?? []);
    expect(found.length).toBeGreaterThan(5);
    expect(Math.min(...found.map((r) => r.commands?.length ?? Infinity))).toBe(3); // an order, a fill, an amend
  });
});

describe("markets that are halted", () => {
  it("the same seed gives the same commands, and a difference is found, with a short list of commands that shows it", () => {
    expect(haltMix(5, 200)).toEqual(haltMix(5, 200));
    expect(haltMix(5, 200)).not.toEqual(haltMix(6, 200));
    const kinds = seeds.slice(0, 20).flatMap((seed) => haltMix(seed, 200)).map((c) => (c.type === "Amend" ? `Amend, ${c.newPrice === undefined ? "same" : "new"} price` : c.type === "ConfigSet" ? `${Object.keys(c.config).length} limits` : c.type));
    expect(new Set(kinds)).toEqual(new Set(["NewLimit", "NewMarket", "NewIOC", "Cancel", "Amend, same price", "Amend, new price", "PhaseChange", "Halt", "Resume", "CancelAll", "OperatorCancel", "0 limits", "2 limits"]));
    expect(checkHalts(3, 60, canonicalReplay)).toBeUndefined();
    // Another engine that lets orders in during a halt, and one that counts the cancelled orders wrongly.
    for (const [right, wrong, least] of [[/"reason":"market halted"/g, '"reason":"wrong phase"', 2], [/"orders":1\b/g, '"orders":2', 2]] as const) {
      const other = (text: string, every: number) => canonicalReplay(text, every).replace(right, wrong);
      const found = seeds.slice(0, 20).flatMap((seed) => checkHalts(seed, 60, other) ?? []);
      expect(found.length).toBeGreaterThan(10);
      expect(Math.min(...found.map((r) => r.commands?.length ?? Infinity))).toBe(least);
    }
  });
});

describe("markets in which traders are disabled (D92)", () => {
  it("are the ones of before with two commands more, and an engine that lets somebody in who is disabled is found with a short list of commands", () => {
    const mixes = seeds.slice(0, 20).map((seed) => haltMix(seed, 200, true));
    const count = (type: string) => mixes.flat().filter((c) => c.type === type).length / mixes.length;
    expect([count("Disable") > 4, count("Enable") > 4, count("NewLimit") > 40]).toEqual([true, true, true]);
    expect(checkHalts(3, 60, canonicalReplay, true)).toBeUndefined();
    for (const [right, wrong, least] of [[/"reason":"trader disabled"/g, '"reason":"wrong phase"', 2], [/("type":"Disabled","since":)\d+/g, "$10", 1], [/,"disabled":\[\[/g, ',"disabled":[[1,', 1]] as const) {
      const other = (text: string, every: number) => canonicalReplay(text, every).replace(right, wrong);
      const found = seeds.slice(0, 20).flatMap((seed) => checkHalts(seed, 60, other, true) ?? []);
      expect(found.length, String(right)).toBeGreaterThan(5);
      expect(Math.min(...found.map((r) => r.commands?.length ?? Infinity)), String(right)).toBe(least);
    }
  });
});

describe("random logs", () => {
  it("the same seed gives the same log, another seed another one", () => {
    const logs = allLogs();
    expect(randomLog(7, randomCommands(7, 40))).toBe(logs[6]);
    expect(randomLog(9, randomCommands(9, 40, false, true))).toBe(logs[8]);
    expect(new Set(logs).size).toBe(logs.length);
  });

  it("have every command type, small and very large numbers, and no total above 2^53 - 1", () => {
    const types = (commands: readonly EngineCommand[]) => new Set(commands.map((c) => c.type));
    const usual = ["NewLimit", "NewMarket", "NewIOC", "NewFOK", "Cancel", "Amend", "ConfigSet", "PhaseChange"];
    expect(types(allCommands().flat())).toEqual(new Set([...usual, "Halt", "Resume", "CancelAll", "OperatorCancel"]));
    expect(types(allCommands().filter((_, i) => seeds[i]! % 3 !== 0).flat())).toEqual(new Set(usual)); // only for whoever asks for them
    const settings = allCommands().flat().flatMap((c) => (c.type === "ConfigSet" ? [c.config, ...(c.config.overrides ?? [])] : []));
    expect(new Set(settings.flatMap(Object.keys))).toEqual(new Set(["collarTicks", "maxOrderQty", "maxAbsPosition", "overrides", "participant"]));
    const scales = { ticks: new Set<number>(), lots: new Set<number>() };
    for (const commands of allCommands()) {
      // Prices are 95 to 105 times one factor and quantities 1 to 20 times another; the limits use the same factors.
      const n = numbersIn(commands);
      const outside = (values: readonly number[], factor: number, lo: number, hi: number) => values.filter((v) => v % factor !== 0 || v / factor < lo || v / factor > hi);
      const ticks = TICK_FACTORS.find((f) => outside(n.prices, f, 95, 105).length === 0) ?? 0;
      const lots = LOT_FACTORS.find((f) => outside(n.lots, f, 1, 20).length === 0) ?? 0;
      scales.ticks.add(ticks);
      scales.lots.add(lots);
      expect(outside(n.ticks, ticks, 3, 10)).toEqual([]);
      expect(outside(n.orderLimits, lots, 1, 20)).toEqual([]);
      expect(outside(n.positionLimits, lots, 10, 60)).toEqual([]);
      expect(n.lots.reduce((sum, q) => sum + q, 0)).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    }
    expect(scales).toEqual({ ticks: new Set(TICK_FACTORS), lots: new Set(LOT_FACTORS) });
  });

  it("a log that is not damaged is valid to the end and gives back its commands, in every version and spelling", () => {
    const types: Record<number, Set<string>> = { 1: new Set(), 2: new Set(), 3: new Set() }; // by version
    const refs: string[] = [];
    let withoutRef = 0; // records that could have one
    let reordered = 0;
    allCommands().forEach((commands, i) => {
      const text = writeLog(commands, new Rand(i));
      const { events, stop } = scanLog(text);
      expect(stop).toBeUndefined();
      text.split("\n").slice(0, -1).forEach((line, k) => {
        const record = JSON.parse(line) as Record<string, unknown>;
        if (!["v", "seq"].includes(Object.keys(record)[0] ?? "")) reordered++;
        const command = commands[k] as EngineCommand;
        types[(record["v"] as number | undefined) ?? 1]?.add(command.type);
        const own = "ref" in record ? { ref: record["ref"] } : {};
        if ("ref" in record) refs.push(record["ref"] as string);
        else if (record["v"] === 3) withoutRef++;
        expect(events[k]).toEqual({ seq: k + 1, ts: 1000 + k, ...own, command: record["v"] === undefined ? inV1(command) : command });
        expect(line.split(":").length).toBe(JSON.stringify(record).split(":").length); // no field is written twice
      });
    });
    const oldest = ["Cancel", "NewIOC", "NewLimit", "NewMarket"];
    const all = [...oldest, "Amend", "ConfigSet", "NewFOK", "PhaseChange", "Halt", "Resume", "CancelAll", "OperatorCancel"].sort();
    expect([1, 2, 3].map((v) => [...(types[v] ?? [])].sort())).toEqual([oldest, all, all]);
    expect(reordered).toBeGreaterThan(100);
    expect(withoutRef).toBeGreaterThan(refs.length);
    expect(new Set(refs.map((r) => r.length)).size).toBe(32); // every length that is allowed
    expect(new Set(refs.join("")).size).toBe(18); // and all the letters that the generator has
  });

  it("have records of all three versions, unusual spelling, and damage in about half of them", () => {
    const logs = allLogs();
    const valid = logs.flatMap((text) => text.split("\n")).filter((l) => parseEventLine(l).ok);
    for (const version of [/^\{"seq":/, /^\{"seq":.*"v":2\}$|^\{"v":2/, /"v":3.*"crc":"[0-9a-f]{8}"\}$/]) expect(valid.filter((l) => version.test(l)).length).toBeGreaterThan(100);
    for (const spelling of [/:\t/, /\d\.0\b/, /\de-1/, /\\u00/, /^\{ /, / \}$/, /\t,/]) expect(valid.filter((l) => spelling.test(l)).length).toBeGreaterThan(50);
    const whole = logs.filter((text) => scanLog(text).stop === undefined).length;
    expect(whole).toBeGreaterThan(100);
    expect(whole).toBeLessThan(200);
  });
});

describe("damage", () => {
  // Always the same twelve records, so a test can say what changed.
  const text = plainLog([
    sell(1, 100, 2),
    withStp(buy(2, 101, 7), "CancelBoth"),
    postBuy(3, 99, 1),
    iocSell(4, 98, 3, "bob"),
    marketBuy(5, 4),
    cancel(1),
    amend(2, { price: 102, qty: 6 }),
    fokBuy(6, 103, 9),
    { type: "ConfigSet", config: { collarTicks: 5, maxOrderQty: 8, overrides: [{ participant: must(participantId("bob")), maxAbsPosition: 20 }] } },
    { type: "PhaseChange", to: "AuctionInput", referencePrice: must(price(100)), bandPercent: 5 },
    { type: "PhaseChange", to: "Closed" },
    sell(7, 100, 1),
  ]);
  const lines = text.split("\n").slice(0, -1);
  const v2 = lines.map((l) => encodeEventV2(must(parseEventLine(l))));
  /** The list with other items in place of `count` items from `at` on. */
  const splice = <T>(list: readonly T[], at: number, count: number, ...by: T[]): T[] => [...list.slice(0, at), ...by, ...list.slice(at + count)];
  /** 200 damaged copies of a log, as lists of lines. */
  const copies = (kind: Damage, of = text): string[][] => Array.from({ length: 200 }, (_, i) => damageLog(of, kind, new Rand(i)).split("\n").slice(0, -1));
  /** The place of the first line that is not the original one. */
  const firstChange = (copy: readonly string[], of: readonly string[] = lines): number => copy.findIndex((l, i) => l !== of[i]);
  /** Copies where exactly one line changed: the number of the line and what it is now. */
  const oneLineChanged = (kind: Damage, of: readonly string[] = lines): [number, string][] =>
    copies(kind, of.map((l) => l + "\n").join("")).filter((copy) => firstChange(copy, of) !== -1).map((copy) => {
      const at = firstChange(copy, of);
      expect(copy).toEqual(splice(of, at, 1, copy[at] as string));
      return [at, copy[at] as string];
    });

  it("cut: a shorter text that starts the same", () => {
    const cuts = Array.from({ length: 200 }, (_, i) => damageLog(text, "cut", new Rand(i)));
    for (const c of cuts) expect(text.startsWith(c) && c.length < text.length).toBe(true);
    expect(new Set(cuts).size).toBeGreaterThan(150);
  });

  it("flip: one bit of one character, in every line and every bit", () => {
    const flips = oneLineChanged("flip").map(([at, now]) => {
      const before = lines[at] as string;
      expect(now.length).toBe(before.length);
      const changed = [...now].flatMap((c, i) => (c === before[i] ? [] : [c.charCodeAt(0) ^ before.charCodeAt(i)]));
      expect(changed).toHaveLength(1);
      return [at, changed[0]] as const;
    });
    expect(new Set(flips.map(([at]) => at)).size).toBe(lines.length);
    expect(new Set(flips.map(([, bit]) => bit))).toEqual(new Set([1, 2, 4, 8, 16, 32, 64]));
  });

  it("value and twice: one field of one record, with a checksum that is right again", () => {
    const body = (line: string) => line.replace(/,"crc":"\w+"\}$/, "}");
    const withRefs = lines.map((l, i) => encodeEvent({ ...must(parseEventLine(l)), ref: must(ref(`ref-${i}`)) }));
    for (const of of [lines, v2, withRefs]) {
      for (const kind of ["value", "twice"] as const) {
        const seen = new Set<string>();
        for (const [at, now] of oneLineChanged(kind, of)) {
          const read = parseEventLine(now);
          if (!read.ok) expect(read.error).not.toBe("checksum mismatch");
          expect(now.includes('"crc"')).toBe(of !== v2);
          // What is the same at the start and at the end stays; one field is between them.
          const [before, after] = [body(of[at] as string), body(now)];
          const field = /"(\w+)":("[^"]*"|[-\d]+|true)/g;
          const whole = [...before.matchAll(field)].find((m) => {
            const [head, tail] = [before.slice(0, m.index), before.slice(m.index + m[0].length)];
            if (!after.startsWith(head) || !after.endsWith(tail) || after.length < head.length + tail.length) return false;
            const middle = after.slice(head.length, after.length - tail.length);
            const [name, value] = [`"${m[1]}":`, m[2] as string];
            const odd = ODD_VALUES.map((o) => name + o);
            const old = name + value;
            const allowed = kind === "value" ? odd : [...odd.flatMap((o) => [`${o},${old}`, `${old},${o}`]), `${old},${old}`];
            return allowed.includes(middle);
          });
          expect(whole, now).toBeDefined();
          seen.add(whole?.[1] ?? "");
        }
        expect([...seen]).toEqual(expect.arrayContaining(["orderId", "participant", "price", "qty", "seq", "side", "ts", "type", "v", ...(of === withRefs ? ["ref"] : [])]));
      }
    }
  });

  it("drop, repeat, swap, blank and extra: whole records, or something between or behind them", () => {
    for (const copy of copies("drop")) expect(copy).toEqual(splice(lines, firstChange(copy) === -1 ? lines.length - 1 : firstChange(copy), 1));
    for (const copy of copies("repeat")) {
      const at = firstChange(copy) === -1 ? lines.length : firstChange(copy);
      expect(copy).toEqual(splice(lines, at, 0, lines[at - 1] as string));
    }
    const swaps = copies("swap").filter((copy) => firstChange(copy) !== -1); // the last record has nobody to swap with
    expect(swaps.length).toBeGreaterThan(150);
    for (const copy of swaps) {
      const at = firstChange(copy);
      expect(copy).toEqual(splice(lines, at, 2, lines[at + 1] as string, lines[at] as string));
    }
    const blanks = copies("blank").map((copy) => copy[firstChange(copy)] as string);
    expect(new Set(blanks)).toEqual(new Set(["", " ", "\t"]));
    const extras = oneLineChanged("extra").map(([at, now]) => now.slice((lines[at] as string).length));
    expect(new Set(extras)).toEqual(new Set([" ", ",", "}", "{}", "\r", "\u00a0", "\ufeff"]));
  });
});

describe("comparing two engines", () => {
  it("names the first line that differs, also when one of them printed less", () => {
    expect(firstDifference("a\nb\n", "a\nb\n")).toBeUndefined();
    expect(firstDifference("a\nb\n", "a\nc\n")).toEqual({ line: 2, ours: "b", theirs: "c" });
    expect(firstDifference("a\nb", "a")).toEqual({ line: 2, ours: "b", theirs: undefined });
  });

  it("an engine that prints the same passes, whatever interval the hashes have", () => {
    for (const every of [1, 7]) expect(compareReplays(randomLog(1, randomCommands(1, 40)), canonicalReplay, every)).toBeUndefined();
    expect(checkSeed(3, 40, canonicalReplay)).toBeUndefined();
  });

  it("finds an engine that forgets one rule, and shrinks the commands to the ones it needs", () => {
    // This one cancels an order in place of filling it when exactly one lot trades.
    const wrong = (text: string, every: number) => canonicalReplay(text, every).replace(/\{"type":"Fill",("makerId":\d+),"takerId":\d+,"price":\d+,"qty":1\}/, '{"type":"Cancelled",$1}');
    const found = seeds.map((seed) => checkSeed(seed, 60, wrong)).filter((r) => r !== undefined);
    expect(found.length).toBeGreaterThan(100);
    let shrunk = 0;
    for (const { ours, commands } of found) {
      expect(ours).toContain('"type":"Fill"');
      if (commands === undefined) continue; // the damage made the quantity 1; the command itself had another one
      shrunk++;
      expect(commands.length).toBeLessThanOrEqual(8); // of 60
      expect(compareReplays(plainLog(commands), wrong)).toBeDefined();
    }
    expect(shrunk).toBeGreaterThan(found.length / 2);
  });

  it("says when a difference is about how a record is written, not about the commands", () => {
    // This one does not know version 1.
    const wrong = (text: string, every: number) => canonicalReplay(text.split(/^(?=\{"seq")/m)[0] as string, every);
    const found = seeds.map((seed) => checkSeed(seed, 40, wrong)).filter((r) => r !== undefined);
    expect(found.length).toBeGreaterThan(20);
    expect(found.every((r) => r.commands === undefined)).toBe(true);
  });
});
