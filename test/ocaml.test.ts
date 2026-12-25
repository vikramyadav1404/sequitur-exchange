// Keeps the two engines' stories the same (D54): every story about the book, the risk gate and the auction is also
// an expect test of the OCaml engine (ocaml/test), with the same name, the same commands and the same text. What
// OCaml really prints is checked by `npm run ocaml:test`; this test needs no OCaml.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readText } from "./support/text.js";

const SOURCES = [
  "test/stories/book.stories.test.ts",
  "test/stories/amendStp.stories.test.ts",
  "test/stories/amendWhole.stories.test.ts",
  "test/stories/fokPostOnly.stories.test.ts",
  "test/stories/halt.stories.test.ts",
  "test/risk/risk.test.ts",
  "test/risk/riskGate.test.ts",
  "test/auction/auction.test.ts",
  "test/auction/rules.test.ts",
  "test/auction/uncross.test.ts",
];

/** Stories about parts that the OCaml engine does not have. */
const NOT_PORTED = ["A7. the feed publishes the indicative price and imbalance during the call"];

/** Text without the indentation that all lines share. */
function dedent(text: string): string {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const indent = Math.min(...lines.map((l) => l.length - l.trimStart().length));
  return lines.map((l) => l.slice(indent).trimEnd()).join("\n");
}

/** TypeScript prints a config and the positions in the order they were given in, OCaml in a fixed order. */
const inFixedOrder = (story: string): string =>
  story.replace(/(?<=^e\d+\. config )\{.*\}$|(?<=^positions )\[.*\](?= last)/gm, (json) => {
    const v = JSON.parse(json) as [string, number][] | Record<string, unknown>;
    if (Array.isArray(v)) return JSON.stringify(v.sort(([a], [b]) => (a < b ? -1 : 1)));
    const keys = ["collarTicks", "maxOrderQty", "maxAbsPosition", "overrides"].filter((k) => k in v);
    return JSON.stringify(Object.fromEntries(keys.map((k) => [k, v[k]])));
  });

/** Name -> text of every story in a TypeScript test file: `it("NAME", ...)` with an inline snapshot. */
function typescriptStories(file: string): [string, string][] {
  const tests = readText(file).matchAll(/^ {2}it\("([A-Z]\d+\. [^"]+)", \(\) => \{\n([\s\S]*?)^ {2}\}\);$/gm);
  return [...tests].flatMap(([, name, body]) => {
    const texts = [...(body ?? "").matchAll(/toMatchInlineSnapshot\(`([\s\S]*?)`\)/g)].map((m) => dedent((m[1] ?? "").replace(/^(\s*)"/, "$1").replace(/"(\s*)$/, "$1")));
    return texts.length === 0 ? [] : [[name ?? "", inFixedOrder(texts.join("\n"))]];
  });
}

/** Name -> text of every `let%expect_test "NAME" = ... [%expect {| ... |}]` in ocaml/test. */
const ocamlStories = new Map(
  readdirSync("ocaml/test")
    .filter((f) => f.endsWith(".ml"))
    .flatMap((f) => [...readText(join("ocaml/test", f)).matchAll(/^let%expect_test "([^"]+)" =\n([\s\S]*?)(?=^let|(?![\s\S]))/gm)])
    .map(([, name, body]) => [name ?? "", dedent([...(body ?? "").matchAll(/\[%expect \{\|([\s\S]*?)\|\}\]/g)].map((m) => m[1]).join("\n"))]),
);

describe("the OCaml engine tells the same stories", () => {
  for (const file of SOURCES) {
    it(file, () => {
      const stories = typescriptStories(file).filter(([name]) => !NOT_PORTED.includes(name));
      expect(stories.length).toBeGreaterThan(0);
      for (const [name, text] of stories) expect(ocamlStories.get(name), name).toBe(text);
    });
  }
});
