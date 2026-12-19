// Unit tests for the risk gate's pure helpers: limits lookup and the canonical form used in the hash.

import { describe, expect, it } from "vitest";
import { canonicalRisk, initialRisk, limitsFor, type RiskState } from "../../src/risk/riskGate.js";
import type { ParticipantId, Price, RiskConfig } from "../../src/domain/types.js";
import { buy, sell, who } from "../support/builders.js";
import { engineStory } from "../support/story.js";

describe("limitsFor", () => {
  const config: RiskConfig = { maxOrderQty: 5, maxAbsPosition: 9, overrides: [{ participant: who("a"), maxOrderQty: 2 }, { participant: who("b"), maxAbsPosition: 1 }] };

  it("an override field wins; a missing override field falls back to the default", () => {
    expect(limitsFor(config, who("a"))).toStrictEqual({ maxOrderQty: 2, maxAbsPosition: 9 });
    expect(limitsFor(config, who("b"))).toStrictEqual({ maxOrderQty: 5, maxAbsPosition: 1 });
    expect(limitsFor(config, who("c"))).toStrictEqual({ maxOrderQty: 5, maxAbsPosition: 9 });
  });

  it("no limit means no key at all", () => {
    expect(limitsFor({}, who("a"))).toStrictEqual({});
    expect(limitsFor({ overrides: [{ participant: who("a"), maxAbsPosition: 3 }] }, who("a"))).toStrictEqual({ maxAbsPosition: 3 });
  });
});

describe("canonicalRisk (part of the state hash)", () => {
  const state = (config: RiskConfig, positions: [string, number][], last?: number): RiskState => ({
    config,
    positions: new Map(positions.map(([p, n]) => [p as ParticipantId, n])),
    lastTradePrice: last as Price | undefined,
  });

  it("empty state", () => {
    expect(JSON.stringify(canonicalRisk(initialRisk()))).toBe('{"config":[null,null,null,[]],"positions":[],"lastTradePrice":null}');
  });

  it("sorts overrides and positions by participant, and writes null for unset limits", () => {
    const s = state(
      { collarTicks: 3, maxAbsPosition: 7, overrides: [{ participant: who("zed"), maxOrderQty: 1 }, { participant: who("amy"), maxAbsPosition: 2 }] },
      [["P2", -4], ["P10", 4], ["A", 0 + 1], ["B", -1]],
      101,
    );
    expect(JSON.stringify(canonicalRisk(s))).toBe(
      '{"config":[3,null,7,[["amy",null,2],["zed",1,null]]],"positions":[["A",1],["B",-1],["P10",4],["P2",-4]],"lastTradePrice":101}',
    );
  });

  it("sorts a reverse-ordered list completely", () => {
    const names = ["z", "y", "x", "w", "v", "u"];
    const s = state({ overrides: names.map((n) => ({ participant: who(n), maxOrderQty: 1 })) }, names.map((n, i) => [n, i + 1] as [string, number]));
    const c = canonicalRisk(s) as { config: [unknown, unknown, unknown, [string][]]; positions: [string, number][] };
    expect(c.config[3].map((o) => o[0])).toEqual(["u", "v", "w", "x", "y", "z"]);
    expect(c.positions.map((p) => p[0])).toEqual(["u", "v", "w", "x", "y", "z"]);
  });

  it("does not depend on the order overrides were listed in or positions were added in", () => {
    const a = state({ overrides: [{ participant: who("x"), maxOrderQty: 1 }, { participant: who("y"), maxOrderQty: 2 }] }, [["x", 1], ["y", -1]]);
    const b = state({ overrides: [{ participant: who("y"), maxOrderQty: 2 }, { participant: who("x"), maxOrderQty: 1 }] }, [["y", -1], ["x", 1]]);
    expect(JSON.stringify(canonicalRisk(a))).toBe(JSON.stringify(canonicalRisk(b)));
  });
});

describe("risk stories (more)", () => {
  it("R7. another participant's open orders don't count toward my position limit", () => {
    expect(engineStory([{ type: "ConfigSet", config: { maxAbsPosition: 3 } }, buy(1, 100, 3, "bob"), buy(2, 100, 3, "alice"), buy(3, 99, 1, "alice")])).toMatchInlineSnapshot(`
      "e1. config {"maxAbsPosition":3}
         | (empty book)
      e2. buy #1 3@100 [bob]
         Accepted #1
         | ---------
         | BID 100 | #1:3
      e3. buy #2 3@100 [alice]
         Accepted #2
         | ---------
         | BID 100 | #1:3 #2:3
      e4. buy #3 1@99 [alice]
         Rejected #3 (risk: position limit)
         | ---------
         | BID 100 | #1:3 #2:3
      positions [] last trade -"
    `);
  });

  it("R8. the sell side of a position limit: selling from a long position is allowed until short beyond the limit", () => {
    expect(
      engineStory([{ type: "ConfigSet", config: { maxAbsPosition: 5 } }, sell(1, 100, 3, "bob"), buy(2, 100, 3, "alice"), sell(3, 101, 7, "alice"), sell(4, 101, 2, "alice")]),
    ).toMatchInlineSnapshot(`
      "e1. config {"maxAbsPosition":5}
         | (empty book)
      e2. sell #1 3@100 [bob]
         Accepted #1
         | ASK 100 | #1:3
         | ---------
      e3. buy #2 3@100 [alice]
         Accepted #2
         Fill #1 <- #2 3@100
         | (empty book)
      e4. sell #3 7@101 [alice]
         Accepted #3
         | ASK 101 | #3:7
         | ---------
      e5. sell #4 2@101 [alice]
         Rejected #4 (risk: position limit)
         | ASK 101 | #3:7
         | ---------
      positions [["alice",3],["bob",-3]] last trade 100"
    `);
  });
});
