// Keeps SPEC.md honest: every rule links to a test that exists, and every invariant is listed.

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const spec = readFileSync("SPEC.md", "utf8");
const rows = spec.split("\n").filter((l) => /^\| [A-Z]+\d+ \|/.test(l));

describe("SPEC.md", () => {
  it("has rules", () => {
    expect(rows.length).toBeGreaterThan(30);
  });

  it("every rule links to an existing test file and test name", () => {
    const problems: string[] = [];
    const ids = new Set<string>();
    for (const row of rows) {
      const cells = row.split("|").map((c) => c.trim());
      const [id, , link] = [cells[1] ?? "", cells[2] ?? "", cells[3] ?? ""];
      if (ids.has(id)) problems.push(`${id}: duplicate id`);
      ids.add(id);
      const m = /^`([^`]+)` > "(.+)"$/.exec(link);
      if (m === null) {
        problems.push(`${id}: no test link`);
        continue;
      }
      const [, file, name] = m as unknown as [string, string, string];
      if (!existsSync(file)) problems.push(`${id}: file ${file} does not exist`);
      else if (!readFileSync(file, "utf8").includes(name)) problems.push(`${id}: test "${name}" not found in ${file}`);
    }
    expect(problems).toEqual([]);
  });

  it("lists every invariant from test/support/invariants.ts", () => {
    const labels = [...readFileSync("test/support/invariants.ts", "utf8").matchAll(/\/\/ --- (.+?) ---/g)].map((m) => m[1] as string);
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.filter((l) => !spec.includes(`| ${l} |`))).toEqual([]);
  });
});
