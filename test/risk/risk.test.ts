// Pre-trade risk gate (D32, D33). Stories through the live exchange, then properties.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { MemoryLogWriter, parseLog } from "../../src/log/eventLog.js";
import { replayEvents } from "../../src/replay/replay.js";
import { limitsFor } from "../../src/risk/riskGate.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import type { EngineCommand, ParticipantId, RiskConfig } from "../../src/domain/types.js";
import { checkCommands, engineCommandsArb, showCommand } from "../gen/commands.js";
import { amend, buy, cancel, iocBuy, marketBuy, sell, who } from "../support/builders.js";
import { engineStory } from "../support/story.js";

const config = (c: RiskConfig): EngineCommand => ({ type: "ConfigSet", config: c });

describe("risk stories", () => {
  it("R1. max order qty: the default limit and a per-participant override", () => {
    expect(
      engineStory([config({ maxOrderQty: 5, overrides: [{ participant: who("alice"), maxOrderQty: 2 }] }), buy(1, 100, 6), buy(2, 100, 5), buy(3, 100, 3, "alice"), buy(4, 100, 2, "alice")]),
    ).toMatchInlineSnapshot(`
      "e1. config {"maxOrderQty":5,"overrides":[{"participant":"alice","maxOrderQty":2}]}
         | (empty book)
      e2. buy #1 6@100
         Rejected #1 (risk: order qty above limit)
         | (empty book)
      e3. buy #2 5@100
         Accepted #2
         | ---------
         | BID 100 | #2:5
      e4. buy #3 3@100 [alice]
         Rejected #3 (risk: order qty above limit)
         | ---------
         | BID 100 | #2:5
      e5. buy #4 2@100 [alice]
         Accepted #4
         | ---------
         | BID 100 | #2:5 #4:2
      positions [] last trade -"
    `);
  });

  it("R2. price collar around the last trade; no collar before the first trade; market orders are not collar-checked", () => {
    expect(
      engineStory([config({ collarTicks: 2 }), sell(1, 150, 1), buy(2, 150, 1), buy(3, 147, 1), buy(4, 148, 1), sell(5, 153, 1), sell(6, 160, 1, "bob"), marketBuy(7, 1)]),
    ).toMatchInlineSnapshot(`
      "e1. config {"collarTicks":2}
         | (empty book)
      e2. sell #1 1@150
         Accepted #1
         | ASK 150 | #1:1
         | ---------
      e3. buy #2 1@150
         Accepted #2
         Fill #1 <- #2 1@150
         | (empty book)
      e4. buy #3 1@147
         Rejected #3 (risk: price outside collar)
         | (empty book)
      e5. buy #4 1@148
         Accepted #4
         | ---------
         | BID 148 | #4:1
      e6. sell #5 1@153
         Rejected #5 (risk: price outside collar)
         | ---------
         | BID 148 | #4:1
      e7. sell #6 1@160 [bob]
         Rejected #6 (risk: price outside collar)
         | ---------
         | BID 148 | #4:1
      e8. market buy #7 1
         Accepted #7
         Cancelled #7 (1 left)
         | ---------
         | BID 148 | #4:1
      positions [["P1",1],["P2",-1]] last trade 150"
    `);
  });

  it("R3. position limit counts open orders as if they filled", () => {
    expect(engineStory([config({ maxAbsPosition: 5 }), buy(1, 100, 3), buy(2, 99, 2), buy(3, 98, 1), sell(4, 100, 3, "bob"), sell(5, 101, 4)])).toMatchInlineSnapshot(`
      "e1. config {"maxAbsPosition":5}
         | (empty book)
      e2. buy #1 3@100
         Accepted #1
         | ---------
         | BID 100 | #1:3
      e3. buy #2 2@99
         Accepted #2
         | ---------
         | BID 100 | #1:3
         | BID  99 | #2:2
      e4. buy #3 1@98
         Rejected #3 (risk: position limit)
         | ---------
         | BID 100 | #1:3
         | BID  99 | #2:2
      e5. sell #4 3@100 [bob]
         Accepted #4
         Fill #1 <- #4 3@100
         | --------
         | BID 99 | #2:2
      e6. sell #5 4@101
         Accepted #5
         | ASK 101 | #5:4
         | ---------
         | BID  99 | #2:2
      positions [["bob",-3],["P1",3]] last trade 100"
    `);
  });

  it("R4. a risk-rejected order burns no id; cancels are never blocked", () => {
    expect(engineStory([buy(1, 100, 9), config({ maxOrderQty: 3 }), buy(2, 100, 9), buy(2, 100, 1), cancel(1)])).toMatchInlineSnapshot(`
      "e1. buy #1 9@100
         Accepted #1
         | ---------
         | BID 100 | #1:9
      e2. config {"maxOrderQty":3}
         | ---------
         | BID 100 | #1:9
      e3. buy #2 9@100
         Rejected #2 (risk: order qty above limit)
         | ---------
         | BID 100 | #1:9
      e4. buy #2 1@100
         Accepted #2
         | ---------
         | BID 100 | #1:9 #2:1
      e5. cancel #1
         Cancelled #1 (9 left)
         | ---------
         | BID 100 | #2:1
      positions [] last trade -"
    `);
  });

  it("R5. amends are checked too: new qty, new price against the collar, and the position", () => {
    expect(
      engineStory([config({ maxOrderQty: 4, collarTicks: 1, maxAbsPosition: 6 }), sell(1, 100, 1, "bob"), buy(2, 100, 1), buy(3, 99, 2), amend(3, { qty: 5 }), amend(3, { price: 97 }), amend(3, { qty: 4 }), buy(4, 99, 2)]),
    ).toMatchInlineSnapshot(`
      "e1. config {"maxOrderQty":4,"collarTicks":1,"maxAbsPosition":6}
         | (empty book)
      e2. sell #1 1@100 [bob]
         Accepted #1
         | ASK 100 | #1:1
         | ---------
      e3. buy #2 1@100
         Accepted #2
         Fill #1 <- #2 1@100
         | (empty book)
      e4. buy #3 2@99
         Accepted #3
         | --------
         | BID 99 | #3:2
      e5. amend #3 qty=5
         Rejected #3 (risk: order qty above limit)
         | --------
         | BID 99 | #3:2
      e6. amend #3 price=97
         Rejected #3 (risk: price outside collar)
         | --------
         | BID 99 | #3:2
      e7. amend #3 qty=4
         Amended #3 -> 4@99
         | --------
         | BID 99 | #3:4
      e8. buy #4 2@99
         Rejected #4 (risk: position limit)
         | --------
         | BID 99 | #3:4
      positions [["P1",1],["bob",-1]] last trade 100"
    `);
  });

  it("R6. a later ConfigSet replaces the whole config", () => {
    expect(engineStory([config({ maxOrderQty: 1 }), iocBuy(1, 100, 2), config({ collarTicks: 3 }), iocBuy(2, 100, 2)])).toMatchInlineSnapshot(`
      "e1. config {"maxOrderQty":1}
         | (empty book)
      e2. ioc buy #1 2@100
         Rejected #1 (risk: order qty above limit)
         | (empty book)
      e3. config {"collarTicks":3}
         | (empty book)
      e4. ioc buy #2 2@100
         Accepted #2
         Cancelled #2 (2 left)
         | (empty book)
      positions [] last trade -"
    `);
  });
});

/** Worst-case exposure per participant: [position + open buys, position - open sells]. */
function exposures(ex: LiveExchange): Map<ParticipantId, [number, number]> {
  const st = ex.current();
  const out = new Map<ParticipantId, [number, number]>();
  const get = (p: ParticipantId) => out.get(p) ?? (out.set(p, [st.risk.positions.get(p) ?? 0, st.risk.positions.get(p) ?? 0]), out.get(p) as [number, number]);
  for (const p of st.risk.positions.keys()) get(p);
  const snap = st.book.snapshot();
  for (const l of snap.bids) for (const o of l.orders) get(o.participant)[0] += o.qty;
  for (const l of snap.asks) for (const o of l.orders) get(o.participant)[1] -= o.qty;
  return out;
}

describe("risk properties", () => {
  it("no accepted order breaks a limit (config set once at the start)", () => {
    checkCommands(engineCommandsArb(), (cmds) => {
      const ex = new LiveExchange(new FakeClock(), new MemoryLogWriter());
      for (const c of cmds) {
        const lastTrade = ex.current().risk.lastTradePrice;
        const cfg = ex.current().risk.config;
        const owner = c.type === "Amend" ? ex.current().book.restingOrder(c.orderId)?.participant : undefined;
        const { outputs } = ex.submit(c);
        const first = outputs[0];
        if (c.type !== "ConfigSet" && c.type !== "PhaseChange" && c.type !== "Cancel" && (first?.type === "Accepted" || first?.type === "Amended")) {
          const participant = c.type === "Amend" ? (owner as ParticipantId) : c.participant;
          const limits = limitsFor(cfg, participant);
          const qty = c.type === "Amend" ? first.type === "Amended" ? first.qty : 0 : c.qty;
          const price = c.type === "Amend" ? c.newPrice : c.type === "NewMarket" ? undefined : c.price;
          if (limits.maxOrderQty !== undefined && qty > limits.maxOrderQty) throw new Error(`accepted qty ${qty} > ${limits.maxOrderQty}: ${showCommand(c)}`);
          if (cfg.collarTicks !== undefined && price !== undefined && lastTrade !== undefined && Math.abs(price - lastTrade) > cfg.collarTicks) {
            throw new Error(`accepted price ${price} outside collar ${lastTrade}±${cfg.collarTicks}: ${showCommand(c)}`);
          }
        }
        for (const [p, [long, short]] of exposures(ex)) {
          const max = limitsFor(cfg, p).maxAbsPosition;
          if (max !== undefined && (long > max || -short > max)) throw new Error(`exposure of ${p} [${long}, ${short}] beyond ${max} after ${showCommand(c)}`);
        }
      }
    });
  });

  it("replay gives the same rejects and the same risk state (configs also in the middle)", () => {
    checkCommands(engineCommandsArb(50, true), (cmds) => {
      const log = new MemoryLogWriter();
      const ex = new LiveExchange(new FakeClock(), log);
      const live = cmds.map((c) => ex.submit(c).outputs);
      const events = parseLog(log.text());
      if (!events.ok) throw new Error(events.error.join("\n"));
      const r = replayEvents(events.value);
      expect(r.outputs).toEqual(live);
      expect(r.state.risk).toEqual(ex.current().risk);
    });
  });
});

describe("the book has no risk logic", () => {
  it("src/book and src/reference never import or mention the risk gate", () => {
    for (const dir of ["src/book", "src/reference"]) {
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
        const src = readFileSync(join(dir, f), "utf8");
        expect(/risk/i.test(src), `${dir}/${f}`).toBe(false);
      }
    }
  });
});
