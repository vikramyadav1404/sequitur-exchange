// Keeps the documentation honest: a file, a heading, a test or an npm command that a text names must exist.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const DOCS = [
  "README.md",
  "BUG_DIARY.md",
  "DECISIONS.md",
  "SPEC.md",
  "docs/writeup.md",
  "docs/design.md",
  "docs/halt.md",
  "docs/cluster.md",
  "docs/ocaml.md",
  "docs/tla.md",
  "docs/security.md",
  "docs/storage.md",
  "docs/three-machines.md",
  "docs/mutation-notes.md",
  "examples/lobster/README.md",
];

/** The anchors that GitHub makes from the headings of a file. */
function anchors(file: string): string[] {
  const text = readFileSync(file, "utf8").replace(/^```[\s\S]*?^```/gm, ""); // a "#" in a code block is no heading
  return [...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => (m[1] ?? "").toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-"));
}

/** Every `[text](target "title")`. In our texts the title of a link to a test is the name of that test. */
const links = (text: string) => [...text.matchAll(/\]\((\S+?)(?: "([^"]+)")?\)/g)].map((m) => ({ target: m[1] ?? "", title: m[2] }));

describe.each(DOCS)("%s", (doc) => {
  const text = readFileSync(doc, "utf8");

  it("every link leads to something that exists", () => {
    const problems = links(text).flatMap(({ target, title }) => {
      if (/^https?:/.test(target)) return [];
      const [path = "", heading] = target.split("#");
      const file = path === "" ? doc : join(dirname(doc), path);
      if (!existsSync(file)) return [`${target}: no such file`];
      if (heading !== undefined && !anchors(file).includes(heading)) return [`${target}: no such heading`];
      if (title !== undefined && !readFileSync(file, "utf8").includes(title)) return [`${target}: no test "${title}"`];
      return [];
    });
    expect(problems).toEqual([]);
  });

  it("every npm command exists", () => {
    const scripts = ["package.json", "web/package.json"].flatMap((f) => Object.keys((JSON.parse(readFileSync(f, "utf8")) as { scripts: Record<string, string> }).scripts));
    const named = [...text.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1] ?? "");
    expect(named.filter((n) => !scripts.includes(n))).toEqual([]);
  });
});

describe("docs/writeup.md", () => {
  it("names the test in every link to a test", () => {
    const toTests = links(readFileSync("docs/writeup.md", "utf8")).filter((l) => l.target.endsWith(".test.ts"));
    expect(toTests.length).toBeGreaterThan(15);
    expect(toTests.filter((l) => l.title === undefined)).toEqual([]);
  });
});
