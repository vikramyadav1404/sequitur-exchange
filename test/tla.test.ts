// Keeps docs/tla.md and the TLA+ model honest (D51): every action maps to code that exists, and every step
// that can be left out has an invariant that breaks and a test of the real code. Running TLC itself needs
// Java, so that is `npm run tla`, not part of `npm test`.

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const model = readFileSync("spec/Recovery.tla", "utf8");
const config = readFileSync("spec/Recovery.cfg", "utf8");
const doc = readFileSync("docs/tla.md", "utf8");
const variants = JSON.parse(readFileSync("spec/variants.json", "utf8")) as { skip: string; breaks: string }[];

/** The cells of the table row that starts with `name`. */
const row = (name: string): string[] | undefined =>
  doc.split("\n").find((l) => l.startsWith(`| \`${name}\` |`))?.split(" | ").map((c) => c.replace(/^\| | \|$/g, ""));
const nextRelation = /^Next ==\n((?: {2}.*\n)+)/m.exec(model)?.[1] ?? "";
const actions = [...nextRelation.matchAll(/\w+/g)].map((m) => m[0]);
const invariants = (/INVARIANTS\n([\s\S]*)$/.exec(config)?.[1] ?? "").split("\n").map((l) => l.trim()).filter(Boolean);

describe("TLA+ model", () => {
  it("docs/tla.md maps every action to functions that exist", () => {
    expect(actions.length).toBeGreaterThan(10);
    const problems = actions.flatMap((a) => {
      const links = [...(row(a)?.[1] ?? "").matchAll(/`([^`]+)` > `([^`]+)`/g)];
      if (links.length === 0) return [`${a}: no function`];
      return links.flatMap(([, file, name]) => {
        if (file === undefined || !existsSync(file)) return [`${a}: no file ${file}`];
        return new RegExp(`\\b${name}(<\\w+>)?\\(`).test(readFileSync(file, "utf8")) ? [] : [`${a}: no ${name}() in ${file}`];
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
      expect(readFileSync(file ?? "", "utf8"), v.skip).toContain(name);
    }
  });

  it("every invariant is explained, and each one breaks in some variant (so none of them is always true)", () => {
    const real = invariants.filter((i) => i !== "TypeOK");
    expect(real.filter((i) => row(i) === undefined)).toEqual([]);
    expect(new Set(variants.map((v) => v.breaks))).toEqual(new Set(real));
  });
});
