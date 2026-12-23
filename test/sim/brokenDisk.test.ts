// Bugs brought back on purpose (D57): without one step of recovery the simulator finds the bug of the diary again.

import { describe, expect, it } from "vitest";
import { BrokenDisk, UNDOABLE, type Undoable } from "../../src/sim/brokenDisk.js";
import { planFor, showStep, type SimPlan, type SimStep } from "../../src/sim/plan.js";
import { shrinkAlike } from "../../src/sim/shrink.js";
import { SimFileSystem } from "../../src/sim/simFs.js";
import { simulate } from "../../src/sim/simulator.js";
import { buy, sell } from "../support/builders.js";

const run = (undo: Undoable, p: SimPlan) => simulate(p, undefined, new BrokenDisk(undo));
const plan = (steps: SimStep[]): SimPlan => ({ seed: 0, durability: { kind: "per-event" }, snapshotEvery: undefined, steps });
const order = (id: number): SimStep => ({ kind: "submit", command: id % 2 === 0 ? buy(id, 90, 1) : sell(id, 110, 1) });
const powerCut: SimStep = { kind: "crash", keep: "none" };

describe("a fix undone", () => {
  const story = (undo: Undoable): string => {
    const p = planFor(UNDOABLE[undo].seed, 60);
    expect(simulate(p).failure).toBeUndefined(); // the same run is fine with the real recovery
    const short = shrinkAlike(p, (q) => run(undo, q));
    return [...short.steps.map(showStep), `-> ${run(undo, short).failure?.reason.replace(/"([0-9a-f]{6})[0-9a-f]{58}"/g, "$1...")}`].join("\n");
  };

  it("B4: an old snapshot comes back and gives the state of other events", () => {
    expect(story("B4")).toMatchInlineSnapshot(`
      "submit {"type":"NewLimit","orderId":6,"participant":"P3","side":"Sell","price":103,"qty":6}
      snapshot
      flip bit 4 at 446308455 of the log
      restart
      submit {"type":"NewLimit","orderId":35,"participant":"P3","side":"Sell","price":95,"qty":3,"postOnly":true}
      -> state hash at seq 1 differs from the oracle: 745534..., expected 03d26c..."
    `);
  });
  it("B5: events that were read after a restart are lost in the next power cut", () => {
    expect(story("B5")).toMatchInlineSnapshot(`
      "submit {"type":"Amend","orderId":1,"newQty":9}
      restart
      power cut (unsynced tail kept: 244213351)
      -> lost acknowledged events: 1 had to survive, the log holds 0"
    `);
  });
  it("B6: the log loses its name, and with it all events", () => {
    expect(story("B6")).toMatchInlineSnapshot(`
      "submit {"type":"Cancel","orderId":18}
      power cut (unsynced tail kept: all)
      -> lost acknowledged events: 1 had to survive, the log holds 0"
    `);
  });

  it("only that one step has no effect: everything else works as before", () => {
    const snapshot: SimStep = { kind: "snapshot" };
    const restart: SimStep = { kind: "restart" };
    const damage: SimStep = { kind: "flip", target: "log", file: 0, at: 40, bit: 0 };
    const failing = (p: SimPlan) => (["B4", "B5", "B6"] as const).filter((undo) => run(undo, p).failure !== undefined);
    expect(failing(plan([order(1), snapshot, order(2), powerCut, order(3), snapshot, powerCut]))).toEqual([]);
    expect(failing(plan([order(1), snapshot, damage, restart, order(2), restart]))).toEqual(["B4"]);
    expect(failing({ ...plan([order(1), snapshot, order(2), restart, powerCut]), durability: { kind: "none" } })).toEqual(["B5"]);
    expect(failing(plan([order(1), powerCut]))).toEqual(["B6"]); // a snapshot would have made the name durable
  });
});

describe("shrinkAlike", () => {
  it("keeps the kind of failure, and leaves a passing plan alone", () => {
    const p = planFor(76, 60); // a power cut shows that a snapshot is ahead of the log
    const reason = (q: SimPlan) => run("B4", q).failure?.reason;
    expect(reason(p)).toMatch(/^snap-\d+\.json is ahead of the log, which holds \d+ records$/);
    expect(reason(shrinkAlike(p, (q) => run("B4", q)))).toMatch(/^snap-\d+\.json is ahead of the log, which holds \d+ records$/);
    expect(shrinkAlike(p, (q) => simulate(q))).toBe(p);
  });
});

describe("the disk that a run is given", () => {
  it("is the one that the exchange uses, so a caller can look at it after every step", () => {
    const disk = new SimFileSystem();
    const records: number[] = []; // in the log, each time a step begins
    simulate(plan([order(1), order(2), { kind: "snapshot" }]), (line) => {
      if (!line.startsWith("        ")) records.push((disk.read("sim/log.ndjson") ?? "").split("\n").length - 1);
    }, disk);
    expect(records).toEqual([0, 1, 2, 2]);
    expect(disk.list("sim")).toEqual(["log.ndjson", "snap-000000000002.json"]);
  });
});
