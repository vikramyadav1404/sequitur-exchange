// The model of three machines (D61): with all rules no promise breaks, and without each single rule one does.
// The large searches are in `npm run machines`; here are smaller ones that need a few seconds.

import { describe, expect, it } from "vitest";
import { inWords, LARGE, WITHOUT } from "../../src/machines/cases.js";
import { allBut, next, PROMISES, RULES, start, type Bounds, type Kind, type Rule, type World } from "../../src/machines/model.js";
import { search } from "../../src/machines/search.js";
import { readText } from "../support/text.js";

const rules = Object.keys(RULES) as Rule[];
const bounds = (orders: number, periods: number, burnt: number, restarts: number, late: 0 | 1 = 0, changes: 1 | 2 = 1): Bounds => ({ orders, periods, burnt, restarts, late, changes });
/** The rows of SPEC.md about rules and promises: id, name, text, and which promise breaks without a rule. */
const rows = [...readText("SPEC.md").matchAll(/^\| Q\d+ \| `(\w+)`: (.+?)(?:\. Without it `(\w+)` breaks)? \|/gm)].map(([, name, text, breaks]) => ({ name, text, breaks }));

describe("three machines", () => {
  it("needs one digit for every number", () => {
    expect(() => start(bounds(5, 5, 0, 0))).toThrow("one digit");
    expect(start(bounds(4, 5, 0, 0)).confirmed).toBe("10");
  });

  it("tells what happened step by step, and there is no shorter story", () => {
    expect(search(allBut("number"), WITHOUT.number.max).found).toMatchInlineSnapshot(`
      {
        "broken": {
          "promise": "once",
          "text": "order 1 is confirmed twice",
        },
        "story": [
          "order 1 comes to machine 1 (main of period 1), which writes it down as line 2",
          "order 1 comes again to machine 1 (main of period 1), which writes it down as line 3",
          "machine 2 copies from machine 1 (main of period 1) up to line 3 and says so",
          "machine 1 (main of period 1) confirms up to line 3: a second machine has said that it has that",
        ],
      }
    `);
    // Without `lock`, seven steps are needed. Every situation that needs fewer is fine.
    const max = WITHOUT.lock.max;
    let level = [start(max)];
    for (let n = 1; n < 7; n++) level = level.flatMap((w) => [...next(w, allBut("lock"), max)].map((s) => (expect(s.broken, s.text).toBeUndefined(), s.world)));
    expect(level.some((w) => [...next(w, allBut("lock"), max)].some((s) => s.broken !== undefined))).toBe(true);
    expect(search(allBut("lock"), max).found?.story).toHaveLength(7);
  });

  // The number says how many situations there are, so that nobody makes the model smaller without a sign. The smallest
  // search comes first: most mistakes show up there already.
  const small: [Bounds, number][] = [
    [bounds(1, 2, 0, 1), 1_014],
    [bounds(1, 2, 1, 1), 6_913],
    [bounds(1, 2, 0, 0, 1, 2), 8_562],
    [bounds(1, 2, 1, 0, 1), 17_228],
    [bounds(1, 2, 2, 1), 20_971],
    [bounds(1, 3, 1, 0), 21_711],
    [bounds(1, 2, 1, 1, 0, 2), 41_501],
    [bounds(2, 2, 1, 1), 41_515],
  ];

  it("with all rules no promise breaks, in whatever order things happen", () => {
    const kinds = new Set<Kind>();
    for (const [max, size] of small) {
      const r = search(allBut(), max);
      expect(r.found, inWords(max)).toBeUndefined();
      expect(r.situations, inWords(max)).toBe(size);
      for (const k of r.kinds) kinds.add(k);
    }
    // Everything has happened. "save" is something of its own only without the rule `disk`.
    const all: Kind[] = ["order", "copy", "slow", "arrive", "lose", "confirm", "restart", "burn", "replace", "join", "operator", "main"];
    expect([...kinds].sort()).toEqual(all.sort());
  });

  it("every rule is needed: without it the promise breaks that SPEC.md names", () => {
    const found = rules.map((rule) => ({ name: rule, text: RULES[rule], breaks: search(allBut(rule), WITHOUT[rule].max).found?.broken.promise }));
    expect(rows.filter((r) => r.breaks !== undefined)).toEqual(found);
    expect(found.map((f) => f.breaks)).toEqual(rules.map((rule) => WITHOUT[rule].breaks));
    expect(rows.filter((r) => r.breaks === undefined)).toEqual(Object.entries(PROMISES).map(([name, text]) => ({ name, text, breaks: undefined })));
    expect(new Set(found.map((f) => f.breaks))).toEqual(new Set(Object.keys(PROMISES))); // so no promise is true whatever happens
  });

  it("goes on after trouble: orders are confirmed after a change of the main, and when another machine is in the place of the burnt one", () => {
    const seen = { "written and confirmed by the third main": 0, "first confirmed by a later main": 0, "the burnt machine was the main": 0, "the new machine becomes the main": 0 };
    search(allBut(), bounds(1, 3, 1, 0), (w) => {
      const [first] = w.machines;
      const isWhole = w.burnt === 1 && w.machines.every((m) => m.is === "main" || m.is === "helper");
      if (w.confirmed.endsWith("31")) seen["written and confirmed by the third main"]++;
      if (/^1011/.test(w.confirmed) && /^1[23]/.test(w.confirmedIn)) seen["first confirmed by a later main"]++;
      if (isWhole && first?.life === 1 && /21$/.test(w.confirmed)) seen["the burnt machine was the main"]++;
      if (isWhole && w.machines.some((m) => m.life === 1 && m.is === "main") && /[23]1$/.test(w.confirmed)) seen["the new machine becomes the main"]++;
    });
    for (const [what, n] of Object.entries(seen)) expect(n, what).toBeGreaterThan(0);
  });

  it("if two logs have a line of the same period at the same place, they are the same up to there", () => {
    let pairs = 0;
    for (const max of [bounds(2, 2, 1, 1), bounds(1, 3, 1, 0), bounds(1, 2, 1, 1, 0, 2)]) {
      search(allBut(), max, ({ machines: [a, b, c] }) => {
        for (const [x, y] of [[a?.log, b?.log], [b?.log, c?.log], [a?.log, c?.log]] as [string, string][]) {
          for (let k = Math.min(x.length, y.length) - 2; k >= 0; k -= 2) {
            if (x[k] !== y[k]) continue;
            pairs++;
            if (x.slice(0, k + 2) !== y.slice(0, k + 2)) expect(x).toBe(y);
            break; // then all shorter ones are the same, too
          }
        }
      });
    }
    expect(pairs).toBeGreaterThan(100_000);
  });

  it("the search tries every situation once, whatever the machines are called (compared with a slow and simple one)", () => {
    for (const max of [bounds(1, 2, 1, 0), bounds(1, 2, 0, 1, 0, 2), bounds(1, 2, 0, 0, 1)]) {
      // Every situation with the names as they are, and then all that are the same under other names count as one.
      const seen = new Map<string, World>([[rename(start(max), [0, 1, 2], false), start(max)]]);
      for (const w of seen.values()) for (const { world } of next(w, allBut(), max)) if (!seen.has(rename(world, [0, 1, 2], false))) seen.set(rename(world, [0, 1, 2], false), world);
      const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
      const different = new Set([...seen.values()].map((w) => orders.flatMap((o) => [rename(w, o, false), rename(w, o, true)]).sort()[0]));
      expect(search(allBut(), max).situations).toBe(different.size);
      expect(seen.size).toBeGreaterThan(2 * different.size);
    }
  });

  /** The whole situation as text, with machine i called names[i], and with the two changes of the main in the other order. */
  function rename(w: World, names: readonly number[], swap: boolean): string {
    const back = (n: number): number => names.indexOf(n);
    const machines = w.machines.map((_, n) => w.machines[back(n)]).map((m) => [m?.is, m?.period, m?.log, m?.disk.period, m?.disk.log, w.machines.map((_, n) => m?.has[back(n)]), m?.life]);
    const changes = w.changes.map((c) => (c === undefined ? null : [c.period, c.locked, c.sure, c.told.map((t) => [names[t.machine], t.life, t.last, t.lines]), c.begins.map((i) => names[i]).sort()]));
    const late = w.late === undefined ? null : [names[w.late.from], names[w.late.to], w.late.period, w.late.log, w.late.askedAt];
    return JSON.stringify([machines, swap ? changes.reverse() : changes, late, w.confirmed, w.confirmedIn, w.shown, w.sent, w.burnt, w.restarts]);
  }
});

describe("what npm run machines tries", () => {
  it("every kind of trouble is in one of the large searches, and each of them is larger than one here", () => {
    const most = (what: keyof Bounds) => Math.max(...LARGE.map((max) => max[what]));
    expect((["orders", "periods", "burnt", "restarts", "late", "changes"] as const).map(most)).toEqual([2, 4, 2, 1, 1, 2]);
    expect(LARGE.map(inWords)).toMatchInlineSnapshot(`
      [
        "2 orders, 3 periods, 1 burnt machine, 1 restart",
        "1 order, 4 periods, 1 burnt machine",
        "1 order, 3 periods, 2 burnt machines, 1 restart",
        "1 order, 3 periods, 1 burnt machine, 1 slow message",
        "1 order, 3 periods, 1 burnt machine, 2 changes of the main at the same time",
      ]
    `);
  });
});
