// Guard: the matching core has no clock, randomness, I/O or process access. Nor has the simulator (D48):
// everything in a run must come from its seed. Nor has the model of three machines (D61).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PURE_DIRS = ["src/book", "src/engine", "src/reference", "src/risk", "src/projection", "src/sim", "src/machines"];
const FORBIDDEN = [/Date\.now/, /new Date\b/, /Math\.random/, /performance\.now/, /from "node:/, /\bprocess\./, /\brequire\(/];

/** The protocol of three machines, and what tries it (D83, D86): the network and the clock are given to them. */
const PURE_FILES = ["src/cluster/member.ts", "src/cluster/journal.ts", "src/cluster/leaderDesk.ts", "src/cluster/simulator.ts"];

describe("pure core", () => {
  for (const file of PURE_FILES) {
    it(`${file} uses no clock, randomness or I/O`, () => {
      expect(FORBIDDEN.filter((re) => re.test(readFileSync(file, "utf8"))).map(String)).toEqual([]);
    });
  }
  for (const dir of PURE_DIRS) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      it(`${dir}/${file} uses no clock, randomness or I/O`, () => {
        const src = readFileSync(join(dir, file), "utf8");
        const hits = FORBIDDEN.filter((re) => re.test(src)).map(String);
        expect(hits).toEqual([]);
      });
    }
  }
});
