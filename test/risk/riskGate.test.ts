// Unit tests for the risk gate's pure helpers: limits lookup and the canonical form used in the hash.

import { describe, expect, it } from "vitest";
import { canonicalRisk, initialRisk, limitsFor, type RiskState } from "../../src/risk/riskGate.js";
import { replayEvents } from "../../src/replay/replay.js";
import type { EngineCommand, ParticipantId, Price, RiskConfig, SeqNo } from "../../src/domain/types.js";
import { amend, buy, cancel, sell, who } from "../support/builders.js";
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

describe("the position limit, both sides of it (D32, D70)", () => {
  const LIMIT = 5;
  const outcome = (commands: EngineCommand[], limit = LIMIT): string => {
    const setup: EngineCommand = { type: "ConfigSet", config: { maxAbsPosition: limit } };
    const list = [...commands.slice(0, -1), setup, ...commands.slice(-1)];
    const last = replayEvents(list.map((command, i) => ({ seq: (i + 1) as SeqNo, ts: 0, command }))).outputs.at(-1)?.[0];
    return last?.type === "Rejected" ? last.reason : String(last?.type);
  };
  /** Alice gets a position of `lots`, and `open` lots more in a resting order of the same side as the next one. */
  const alice = (lots: number, side: "Buy" | "Sell", open: number): EngineCommand[] => [
    ...(lots === 0 ? [] : lots > 0 ? [sell(1, 100, lots, "bob"), buy(2, 100, lots, "alice")] : [buy(1, 100, -lots, "bob"), sell(2, 100, -lots, "alice")]),
    ...(open === 0 ? [] : [side === "Buy" ? buy(3, 50, open, "alice") : sell(3, 150, open, "alice")]),
  ];

  it("R9. whoever is beyond a limit that was lowered can come back in steps of any size, and get no further away", () => {
    expect(
      engineStory([
        buy(1, 100, 10, "bob"), sell(2, 100, 10, "alice"), { type: "ConfigSet", config: { maxAbsPosition: 5 } },
        sell(3, 101, 1, "alice"), buy(4, 99, 2, "alice"), buy(5, 101, 1, "bob"), sell(6, 99, 2, "bob"), buy(7, 98, 14, "alice"), buy(8, 98, 13, "alice"),
      ]),
    ).toMatchInlineSnapshot(`
      "e1. buy #1 10@100 [bob]
         Accepted #1
         | ---------
         | BID 100 | #1:10
      e2. sell #2 10@100 [alice]
         Accepted #2
         Fill #1 <- #2 10@100
         | (empty book)
      e3. config {"maxAbsPosition":5}
         | (empty book)
      e4. sell #3 1@101 [alice]
         Rejected #3 (risk: position limit)
         | (empty book)
      e5. buy #4 2@99 [alice]
         Accepted #4
         | --------
         | BID 99 | #4:2
      e6. buy #5 1@101 [bob]
         Rejected #5 (risk: position limit)
         | --------
         | BID 99 | #4:2
      e7. sell #6 2@99 [bob]
         Accepted #6
         Fill #4 <- #6 2@99
         | (empty book)
      e8. buy #7 14@98 [alice]
         Rejected #7 (risk: position limit)
         | (empty book)
      e9. buy #8 13@98 [alice]
         Accepted #8
         | --------
         | BID 98 | #8:13
      positions [["alice",-8],["bob",8]] last trade 99"
    `);
  });

  it("R10. without a limit nobody gets beyond 2^53 - 1 lots, so every position stays exact", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(
      engineStory([
        sell(1, 100, max, "alice"), buy(2, 100, max, "bob"), sell(3, 100, 1, "alice"), buy(4, 100, 1, "bob"),
        buy(5, 100, 2, "alice"), sell(6, 100, 2, "bob"), sell(7, 101, 2, "alice"), sell(8, 101, 1, "alice"),
      ]),
    ).toMatchInlineSnapshot(`
      "e1. sell #1 9007199254740991@100 [alice]
         Accepted #1
         | ASK 100 | #1:9007199254740991
         | ---------
      e2. buy #2 9007199254740991@100 [bob]
         Accepted #2
         Fill #1 <- #2 9007199254740991@100
         | (empty book)
      e3. sell #3 1@100 [alice]
         Rejected #3 (risk: position limit)
         | (empty book)
      e4. buy #4 1@100 [bob]
         Rejected #4 (risk: position limit)
         | (empty book)
      e5. buy #5 2@100 [alice]
         Accepted #5
         | ---------
         | BID 100 | #5:2
      e6. sell #6 2@100 [bob]
         Accepted #6
         Fill #5 <- #6 2@100
         | (empty book)
      e7. sell #7 2@101 [alice]
         Accepted #7
         | ASK 101 | #7:2
         | ---------
      e8. sell #8 1@101 [alice]
         Rejected #8 (risk: position limit)
         | ASK 101 | #7:2
         | ---------
      positions [["bob",9007199254740989],["alice",-9007199254740989]] last trade 100"
    `);
  });

  it("is exactly the sentence of D32 for every position, order and rest around the limit", () => {
    for (let position = -12; position <= 12; position++) {
      for (const open of [0, 1, 4]) {
        for (let lots = 1; lots <= 20; lots++) {
          const what = `position ${position}, open ${open}, order ${lots}`;
          expect(outcome([...alice(position, "Buy", open), buy(9, 50, lots, "alice")]), `buy, ${what}`).toBe(position + open + lots <= LIMIT ? "Accepted" : "risk: position limit");
          expect(outcome([...alice(position, "Sell", open), sell(9, 150, lots, "alice")]), `sell, ${what}`).toBe(position - open - lots >= -LIMIT ? "Accepted" : "risk: position limit");
        }
      }
    }
  });

  it("an amended order counts with its new lots and not with its old ones; one that asks for less can still be too much", () => {
    const over = [...alice(4, "Buy", 0), buy(3, 50, 6, "alice")]; // 4 + 6 = 10, and then the limit is 5
    expect(outcome([...over, amend(3, { qty: 1 })])).toBe("Amended"); // 4 + 1
    expect(outcome([...over, amend(3, { qty: 2 })])).toBe("risk: position limit"); // 4 + 2, although it is less than before
    expect(outcome([...over, amend(3, { price: 51 })])).toBe("risk: position limit"); // the lots stay 6
    expect(outcome([...over, cancel(3)])).toBe("Cancelled");
    expect(outcome([...alice(-10, "Buy", 2), amend(3, { qty: 3 })])).toBe("Amended"); // -10 + 3 = -7: beyond the limit, and on the way back
  });

  it("is exact at the largest limit, where the open lots alone are more than a number can hold", () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    // Alice is short by the whole limit. Then she may buy twice as much: back to 0, and up to the limit on the other side.
    // Her open lots are 2^54 - 3, and a number would hold 2^54 - 4 for them.
    const short = [buy(1, 100, MAX, "bob"), sell(2, 100, MAX, "alice"), buy(3, 50, MAX, "alice"), buy(4, 50, MAX - 1, "alice")];
    expect(outcome([...short, buy(9, 50, 1, "alice")], MAX)).toBe("Accepted"); // exactly at the limit
    expect(outcome([...short, buy(9, 50, 2, "alice")], MAX)).toBe("risk: position limit"); // one lot above it
    const long = [sell(1, 100, MAX, "bob"), buy(2, 100, MAX, "alice"), sell(3, 150, MAX, "alice"), sell(4, 150, MAX - 1, "alice")];
    expect(outcome([...long, sell(9, 150, 1, "alice")], MAX)).toBe("Accepted");
    expect(outcome([...long, sell(9, 150, 2, "alice")], MAX)).toBe("risk: position limit");
  });
});
