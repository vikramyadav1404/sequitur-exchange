// Keeps docs/tla.md and the TLA+ model honest (D51): every action maps to code that exists, and every step
// that can be left out has an invariant that breaks and a test of the real code. Running TLC itself needs
// Java, so that is `npm run tla`, not part of `npm test`.

import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readText } from "./support/text.js";

const doc = readText("docs/tla.md");

/** The cells of the table row that starts with `name`. */
const row = (name: string): string[] | undefined =>
  doc.split("\n").find((l) => l.startsWith(`| \`${name}\` |`))?.split(" | ").map((c) => c.replace(/^\| | \|$/g, ""));
const names = (text: string | undefined): string[] => (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);

describe.each([
  ["Recovery", "variants.json", 10],
  ["Matching", "Matching.variants.json", 3],
  ["Cluster", "Cluster.variants.json", 9],
  ["Amend", "Amend.variants.json", 3],
])("TLA+ model: %s", (name, file, atLeast) => {
  const model = readText(`spec/${name}.tla`);
  const config = readText(`spec/${name}.cfg`);
  const variants = JSON.parse(readText(`spec/${file}`)) as { skip: string; breaks: string }[];
  const nextRelation = /^Next ==\n((?: {2}.*\n)+)/m.exec(model)?.[1] ?? "";
  const actions = [...nextRelation.matchAll(/\w+/g)].map((m) => m[0]);
  const invariants = [...names(/INVARIANTS\n((?: {2}.*\n)*)/.exec(config)?.[1]), ...names(/PROPERTIES\n((?: {2}.*\n)*)/.exec(config)?.[1])];

  it("docs/tla.md maps every action to functions that exist", () => {
    expect(actions.length).toBeGreaterThan(atLeast);
    const problems = actions.flatMap((a) => {
      const links = [...(row(a)?.[1] ?? "").matchAll(/`([^`]+)` > `([^`]+)`/g)];
      if (links.length === 0) return [`${a}: no function`];
      return links.flatMap(([, file, name]) => {
        if (file === undefined || !existsSync(file)) return [`${a}: no file ${file}`];
        return new RegExp(`\\b${name}(<\\w+>)?\\(`).test(readText(file)) ? [] : [`${a}: no ${name}() in ${file}`];
      });
    });
    expect(problems).toEqual([]);
  });

  it("every step that can be left out breaks an invariant of the model and has a test of the real code", () => {
    const steps = new Set([...model.matchAll(/Does\("([^"]+)"\)/g)].map((m) => m[1]));
    expect(new Set(variants.map((v) => v.skip))).toEqual(steps);
    for (const v of variants) {
      expect(invariants, v.skip).toContain(v.breaks);
      const [, breaks, test] = row(v.skip) ?? [];
      expect(breaks, v.skip).toBe(`\`${v.breaks}\``);
      const [, file, name] = /^`([^`]+)` > "(.+)"$/.exec(test ?? "") ?? [];
      expect(readText(file ?? ""), v.skip).toContain(name);
    }
  });

  it("every invariant is explained, and each one breaks in some variant (so none of them is always true)", () => {
    const real = invariants.filter((i) => i !== "TypeOK");
    expect(real.filter((i) => row(i) === undefined)).toEqual([]);
    expect(new Set(variants.map((v) => v.breaks))).toEqual(new Set(real));
  });
});
