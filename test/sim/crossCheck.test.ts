// The random logs that both engines are compared on, and the comparison itself (D54). The OCaml engine needs
// OCaml, so it takes part in `npm run ocaml:diff`, not here. Here a changed TypeScript engine plays the other one.

import { describe, expect, it } from "vitest";
import { parseEventLine, scanLog } from "../../src/log/eventLog.js";
import { canonicalReplay } from "../../src/replay/canonical.js";
import { checkSeed, compareReplays, firstDifference, plainLog } from "../../src/sim/crossCheck.js";
import { randomCommands, randomLog } from "../../src/sim/logText.js";
import type { EngineCommand } from "../../src/domain/types.js";

const seeds = Array.from({ length: 300 }, (_, i) => i + 1);
const logs = seeds.map((seed) => randomLog(seed, randomCommands(seed, 40)));
/** Largest number in a command that is a price or a number of lots. */
const numbers = (c: EngineCommand): number[] => [...JSON.stringify(c).matchAll(/"(?:price|qty|newPrice|newQty|referencePrice|maxOrderQty|maxAbsPosition|collarTicks)":(\d+)/g)].map((m) => Number(m[1]));

describe("random logs", () => {
  it("the same seed gives the same log, another seed another one", () => {
    expect(randomLog(7, randomCommands(7, 40))).toBe(logs[6]);
    expect(new Set(logs).size).toBe(logs.length);
  });

  it("have every command type, small and very large numbers, and no total above 2^53 - 1", () => {
    const all = seeds.map((seed) => randomCommands(seed, 40));
    expect(new Set(all.flat().map((c) => c.type))).toEqual(new Set(["NewLimit", "NewMarket", "NewIOC", "NewFOK", "Cancel", "Amend", "ConfigSet", "PhaseChange"]));
    const largest = all.map((cmds) => Math.max(...cmds.flatMap(numbers)));
    expect(largest.filter((n) => n > 1e15).length).toBeGreaterThan(20);
    expect(largest.filter((n) => n < 1000).length).toBeGreaterThan(20);
    for (const cmds of all) {
      const lots = cmds.map((c): number => ("qty" in c ? c.qty : c.type === "Amend" ? (c.newQty ?? 0) : 0));
      expect(lots.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    }
  });

  it("have records of all three versions, unusual spelling, and damage in about half of them", () => {
    const lines = logs.flatMap((text) => text.split("\n"));
    const valid = lines.filter((l) => parseEventLine(l).ok);
    for (const version of [/^\{"seq":/, /^\{"seq":.*"v":2\}$|^\{"v":2/, /"v":3.*"crc":"[0-9a-f]{8}"\}$/]) expect(valid.filter((l) => version.test(l)).length).toBeGreaterThan(100);
    for (const spelling of [/:\t/, /\d\.0\b/, /\de-1/, /\\u00/]) expect(valid.filter((l) => spelling.test(l)).length).toBeGreaterThan(100);
    const whole = logs.filter((text) => scanLog(text).stop === undefined).length;
    expect(whole).toBeGreaterThan(100);
    expect(whole).toBeLessThan(200);
  });

  it("undamaged spelling does not change what is read: the events are the commands", () => {
    for (const seed of seeds.slice(0, 100)) {
      const commands = randomCommands(seed, 40);
      const { events, stop } = scanLog(randomLog(seed, commands));
      if (stop !== undefined) continue;
      events.forEach((e, i) => expect(e.command.type).toBe(commands[i]?.type));
    }
  });
});

describe("comparing two engines", () => {
  it("names the first line that differs, also when one of them printed less", () => {
    expect(firstDifference("a\nb\n", "a\nb\n")).toBeUndefined();
    expect(firstDifference("a\nb\n", "a\nc\n")).toEqual({ line: 2, ours: "b", theirs: "c" });
    expect(firstDifference("a\nb", "a")).toEqual({ line: 2, ours: "b", theirs: undefined });
  });

  it("an engine that prints the same passes, whatever interval the hashes have", () => {
    for (const every of [1, 7]) expect(compareReplays(logs[0] as string, canonicalReplay, every)).toBeUndefined();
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
