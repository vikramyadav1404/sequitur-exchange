// Keeps docs/three-machines.md in line with the model (D61, D62): the rules, their stories, and what the guide says.

import { describe, expect, it } from "vitest";
import { WITHOUT } from "../../src/machines/cases.js";
import { allBut, next, PROMISES, RULES, start, type Bounds, type Rule, type World } from "../../src/machines/model.js";
import { print, search } from "../../src/machines/search.js";
import { readText } from "../support/text.js";

const doc = readText("docs/three-machines.md");
const rules = Object.keys(RULES) as Rule[];

// Only calculation, so the time says something about the computer and nothing about the program. A busy Windows laptop can need many times as long as Linux.
describe("docs/three-machines.md", { timeout: 600_000 }, () => {
  it("says in its first sentence that it is not built", () => {
    expect(doc.split("\n")[2]).toMatch(/^This is a design, and it is not built\./);
  });

  // Both in one test, because every search takes a while.
  it("every rule is needed: without it the promise breaks that SPEC.md names, and the story in the document is the one that the model tells today", () => {
    const parts = doc.split(/^#### /m).slice(1);
    expect(parts.map((p) => p.split("\n")[0])).toEqual(rules.map((r) => `\`${r}\`: ${RULES[r]}`));
    const spec = [...readText("SPEC.md").matchAll(/^\| Q\d+ \| `(\w+)`: (.+?)(?:\. Without it `(\w+)` breaks)? \|/gm)].map(([, name, text, breaks]) => ({ name, text, breaks }));
    const promises = Object.entries(PROMISES).map(([name, text]) => ({ name, text, breaks: undefined }));
    expect(spec).toEqual([...promises, ...rules.map((name) => ({ name, text: RULES[name], breaks: WITHOUT[name].breaks }))]);
    expect(new Set(rules.map((r) => WITHOUT[r].breaks))).toEqual(new Set(Object.keys(PROMISES))); // so no promise is true whatever happens
    for (const [k, rule] of rules.entries()) {
      const { found } = search(allBut(rule), WITHOUT[rule].max);
      expect(found?.broken.promise, rule).toBe(WITHOUT[rule].breaks);
      expect(/^```\n([\s\S]*?)\n```$/m.exec(parts[k] ?? "")?.[1], rule).toBe(found === undefined ? undefined : print(found));
    }
  });
});

describe("the guide for the operator, step by step in the model", () => {
  const max: Bounds = { orders: 2, periods: 3, burnt: 1, restarts: 1, late: 0, changes: 1 };
  /** Go from one situation to another by steps that start with these words. Each of them has to be possible, and right. */
  function walk(from: World, ...steps: string[]): World {
    return steps.reduce((w, words) => {
      const step = [...next(w, allBut(), max)].find((s) => s.text.startsWith(words));
      expect(step, words).toBeDefined();
      expect(step?.broken, words).toBeUndefined();
      return step?.world ?? w;
    }, from);
  }
  const change = (to: number, one: number, two: number, main: number): string[] => [
    `the operator begins a change to period ${to} and locks machine ${one}`,
    `the operator locks machine ${two} for period ${to}`,
    `the operator asks machine ${one} again`,
    `the operator tells machine ${main} to begin period ${to}`,
  ];
  const isMain = (w: World): string[] => w.machines.flatMap((m, i) => (m.is === "main" ? [`machine ${i + 1}, period ${m.period}`] : []));

  it("the main has burned: after the change its orders go on, and an empty machine takes its place", () => {
    const burning = walk(start(max), "order 1 comes to machine 1", "machine 2 copies from machine 1 (main of period 1) up to line 2", "machine 1 burns");
    const w = walk(burning, ...change(2, 3, 2, 2)); // machine 2 has more lines, whichever of them he locks first
    expect(walk(burning, ...change(2, 2, 3, 2))).toEqual(w);
    // Order 1 was on two disks, but nobody had confirmed it. Now it is confirmed together with the first line of the new main.
    const done = walk(w, "machine 3 copies from machine 2 (main of period 2) up to line 3", "machine 2 (main of period 2) confirms up to line 3");
    expect(done.confirmed).toBe("101120");
    const whole = walk(done, "an empty machine takes the place of machine 1", "the new machine 1 asks both others for their period, and copies everything from machine 2");
    expect(whole.machines.map((m) => m.log)).toEqual(["101120", "101120", "101120"]);
  });

  it("a helper has burned: the market goes on without a change of the main", () => {
    const w = walk(start(max), "machine 3 burns", "order 1 comes to machine 1", "machine 2 copies from machine 1 (main of period 1) up to line 2", "machine 1 (main of period 1) confirms up to line 2");
    expect([w.confirmed, isMain(w)]).toEqual(["1011", ["machine 1, period 1"]]);
  });

  it("the main was only cut off: it can't confirm any more, and later it drops what the new main does not have", () => {
    const w = walk(start(max), "order 1 comes to machine 1", ...change(2, 2, 3, 2), "order 2 comes to machine 1");
    expect(isMain(w)).toEqual(["machine 1, period 1", "machine 2, period 2"]);
    expect([...next(w, allBut(), max)].filter((s) => /^machine [23] copies from machine 1/.test(s.text))).toEqual([]); // both refuse it
    const again = walk(w, "order 1 comes again to machine 2", "machine 3 copies from machine 2 (main of period 2) up to line 3", "machine 2 (main of period 2) confirms up to line 3");
    const back = walk(again, "machine 1 copies from machine 2 (main of period 2) up to line 3, drops what it had from line 2 on");
    expect([back.confirmed, back.machines[0]?.log, isMain(back)]).toEqual(["102021", "102021", ["machine 2, period 2"]]);
  });

  it("begin gets no answer, or the new main loses its power: the same call again, to the same machine", () => {
    const begun = walk(start(max), ...change(2, 1, 2, 1));
    expect([...next(begun, allBut(), max)].map((s) => s.text)).toContain("machine 1 loses its power and starts again"); // and nothing is gone
    const w = walk(begun, "machine 1 loses its power");
    expect(isMain(w)).toEqual([]);
    const tells = [...next(w, allBut(), max)].map((s) => s.text).filter((t) => t.startsWith("the operator tells"));
    expect(tells).toEqual([expect.stringContaining("tells machine 1 to begin period 2")]); // and not machine 2
    expect(isMain(walk(w, "the operator tells machine 1 to begin period 2"))).toEqual(["machine 1, period 2"]);
  });

  it("the operator does not know how far he got: he starts over with a higher number", () => {
    const w = walk(start(max), "the operator begins a change to period 2 and locks machine 1", "the operator locks machine 2 for period 2");
    expect(isMain(w)).toEqual([]); // one of the two was the main
    expect(isMain(walk(w, ...change(3, 3, 2, 3)))).toEqual(["machine 3, period 3"]);
  });
});
