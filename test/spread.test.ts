// Guard for D65: `f(...list)` makes every item an argument, and the arguments of a call lie on the stack. How many fit there
// depends on the program that runs the code, so a list that grows with the market must never be spread into a call.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readText } from "./support/text.js";

/** These lists stay short, whatever the market does. */
const SHORT = [
  "src/cli/cluster.ts: Math.max(0, ...known.map(", // three machines, here and in src/cluster
  "src/cluster/config.ts: all.push(...(", // the keys of one pair in a file that the operator writes
  "src/cluster/runner.ts: Math.max(0, ...this.heardFrom.values(",
  "src/cluster/simulator.ts: Math.max(...this.machines.map(",
  "src/machines/model.ts: Math.max(...m.has",
  "src/machines/model.ts: Math.max(...others(",
  "src/machines/model.ts: Math.max(...w.machines.map(",
  "web/src/components/Ladder.tsx: Math.max(1, ...asks.map(", // the best few prices
  "web/src/components/Ladder.tsx: Math.max(1, ...asks.map(([, q]) => q), ...bids.map(",
  "web/src/components/PriceChart.tsx: Math.min(...prices",
  "web/src/components/PriceChart.tsx: Math.max(...prices",
  "web/src/pages/RealData.tsx: Math.max(1, ...asks.concat(",
];

/** Every spread in the arguments of a call, as the text from the call to the end of what is spread (or to its next bracket). */
function spreadsInCalls(source: string): string[] {
  const text = source.replaceAll(/\/\*[\s\S]*?\*\/|\/\/.*/g, "").replaceAll(/"(?:[^"\\\n]|\\.)*"/g, '""');
  const found: string[] = [];
  for (let at = text.indexOf("..."); at !== -1; at = text.indexOf("...", at + 3)) {
    let depth = 0;
    let open = at - 1;
    for (; open >= 0; open--) {
      if (")]}".includes(text[open] as string)) depth++;
      else if ("([{".includes(text[open] as string) && depth-- === 0) break;
    }
    const called = /([\w$.]+|[\])>])\s*$/.exec(text.slice(0, open));
    if (text[open] !== "(" || called === null || /^(?:if|while|for|switch|return|of|in|constructor)$/.test(called[1] as string)) continue;
    const rest = /^[^(),;]*\(?/.exec(text.slice(at)) as RegExpExecArray;
    if (/^\.\.\.\w+\s*:/.test(rest[0])) continue; // a function with any number of parameters
    found.push(`${called[1]}${text.slice(open, at)}${rest[0]}`.replaceAll(/\s+/g, " "));
  }
  return found;
}

const filesIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name).replaceAll("\\", "/")] : []));

describe("no list that grows with the market is spread into a call", () => {
  it("finds what it looks for, and nothing else", () => {
    const source = `
      out.push(...list); Math.max(1, ...book.levels.map((l) => l.qty)); new Foo(a, ...rest);
      f(g(x), [1, 2], ...tail) // h(...comment)
      const copy = [...list, ...more]; const o = { ...a, b: [...c] }; new Set([...a, ...b]); g({ ...o }); "f(...text)";
      const any = (...args: number[]) => args; function many(first: string, ...others: string[]) {}
      if ([...list].length > 0) return [...list]; items.map((x) => [...x]);`;
    expect(spreadsInCalls(source)).toEqual(["out.push(...list", "Math.max(1, ...book.levels.map(", "Foo(a, ...rest", "f(g(x), [1, 2], ...tail"]);
  });

  it("in the whole program there are only the ones above", () => {
    const found = ["src", "web/src"].flatMap(filesIn).flatMap((file) => spreadsInCalls(readText(file)).map((s) => `${file}: ${s}`));
    expect(found.sort()).toEqual([...SHORT].sort());
  });

  it("and nobody uses the older way to do the same", () => {
    const hits = ["src", "web/src"].flatMap(filesIn).filter((file) => /\.apply\((?:null|undefined|this|Math|String|console)\b|Reflect\.apply/.test(readText(file)));
    expect(hits).toEqual([]);
  });
});
