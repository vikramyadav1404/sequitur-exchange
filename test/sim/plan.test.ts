// The simulator's building blocks (D48): seeded choices, the command stream, plans, and the disk.

import { describe, expect, it } from "vitest";
import { Rand } from "../../src/sim/rand.js";
import { planFor, showSettings, showStep, type SimPlan, type SimStep } from "../../src/sim/plan.js";
import { SimFileSystem } from "../../src/sim/simFs.js";
import { initialState, stepInPlace } from "../../src/engine/engine.js";
import type { EngineCommand, SeqNo } from "../../src/domain/types.js";
import { cancel } from "../support/builders.js";

const seeds = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);
const count = <T>(items: readonly T[]): Map<T, number> => {
  const m = new Map<T, number>();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
};

describe("Rand", () => {
  it("int reaches both ends and nothing outside; the same seed repeats itself", () => {
    const r = new Rand(1);
    const seen = new Set(Array.from({ length: 500 }, () => r.int(3, 6)));
    expect([...seen].sort()).toEqual([3, 4, 5, 6]);
    const draw = (seed: number) => {
      const x = new Rand(seed);
      return Array.from({ length: 20 }, () => x.int(0, 1000));
    };
    expect(draw(5)).toEqual(draw(5));
    expect(draw(5)).not.toEqual(draw(6));
  });

  it("chance, pick and weighted follow their probabilities; a weight of 0 is never picked", () => {
    const r = new Rand(2);
    const times = Array.from({ length: 4000 });
    const yes = times.filter(() => r.chance(25)).length;
    expect(yes).toBeGreaterThan(850);
    expect(yes).toBeLessThan(1150);
    expect(times.some(() => r.chance(0))).toBe(false);
    expect(times.every(() => r.chance(100))).toBe(true);
    const even = count(times.map(() => r.pick(["a", "b"])));
    expect(Math.abs((even.get("a") ?? 0) - 2000)).toBeLessThan(200);
    const w = count(times.map(() => r.weighted([[0, "never"], [3, "often"], [0, "never"], [1, "seldom"], [0, "never"]])));
    expect(w.get("never")).toBeUndefined();
    expect(Math.abs((w.get("often") ?? 0) - 3000)).toBeLessThan(200);
  });

  it("picking from nothing is an error", () => {
    expect(() => new Rand(1).pick([])).toThrow("nothing to pick from");
    expect(() => new Rand(1).weighted([[0, "x"]])).toThrow("nothing to pick from");
  });
});

describe("plans", () => {
  const plans = seeds(120).map((s) => planFor(s));
  const commands = plans.flatMap((p) => p.steps.flatMap((s) => (s.kind === "submit" ? [s.command] : [])));

  it("a seed always gives the same plan, and a longer plan starts with the shorter one", () => {
    expect(planFor(9, 80)).toEqual(planFor(9, 80));
    expect(planFor(9, 200).steps.slice(0, 80)).toEqual(planFor(9, 80).steps);
    expect(planFor(9).steps).toHaveLength(200);
    expect(planFor(10, 80).steps).not.toEqual(planFor(9, 80).steps);
  });

  it("every kind of step, policy and snapshot setting is used, and some seeds leave a fault out", () => {
    const kinds = count(plans.flatMap((p) => p.steps.map((s) => s.kind)));
    expect([...kinds.keys()].sort()).toEqual(["crash", "failFsync", "flip", "restart", "snapshot", "submit"]);
    expect(kinds.get("submit") ?? 0).toBeGreaterThan(plans.length * 100); // mostly commands
    expect(new Set(plans.map((p) => p.durability.kind))).toEqual(new Set(["per-event", "batch", "none"]));
    expect(plans.some((p) => p.snapshotEvery === undefined) && plans.some((p) => p.snapshotEvery === 1)).toBe(true);
    for (const fault of ["crash", "failFsync", "flip", "restart", "snapshot"]) {
      expect(plans.some((p) => p.steps.every((s) => s.kind !== fault)), fault).toBe(true);
    }
    const crashes = plans.flatMap((p) => p.steps.flatMap((s) => (s.kind === "crash" ? [typeof s.keep === "number" ? "torn" : s.keep] : [])));
    expect(new Set(crashes)).toEqual(new Set(["none", "all", "torn"]));
    const targets = plans.flatMap((p) => p.steps.flatMap((s) => (s.kind === "flip" ? [s.target] : [])));
    expect(new Set(targets)).toEqual(new Set(["log", "snapshot"]));
  });

  it("every type of command is generated, with and without its optional parts", () => {
    const types = count(commands.map((c) => (c.type === "NewLimit" && c.postOnly === true ? "PostOnly" : c.type)));
    expect([...types.keys()].sort()).toEqual(["Amend", "Cancel", "CancelAll", "ConfigSet", "Halt", "NewFOK", "NewIOC", "NewLimit", "NewMarket", "OperatorCancel", "PhaseChange", "PostOnly", "Resume"]);
    // A fifth of the seeds has halts and mass cancels (D88). A halt ends soon, or the rest of the plan would only be refused.
    const stops = plans.map((p) => ({ seed: p.seed, types: p.steps.flatMap((s) => (s.kind === "submit" && ["Halt", "Resume", "CancelAll", "OperatorCancel"].includes(s.command.type) ? [s.command.type] : [])) }));
    const have = stops.filter((s) => s.types.length > 0).map((s) => s.seed);
    expect(have.every((seed) => seed % 5 === 0)).toBe(true);
    expect(have.length).toBeGreaterThan(20); // of 24
    const all = count(stops.flatMap((s) => s.types));
    expect(all.get("Resume") ?? 0).toBeGreaterThan(0.6 * (all.get("Halt") ?? 0));
    expect(new Set(commands.flatMap((c) => (c.type === "OperatorCancel" ? [c.everybody ?? "one"] : [])))).toEqual(new Set([true, "one"]));
    const phases = commands.flatMap((c) => (c.type === "PhaseChange" ? [c.to] : []));
    expect(new Set(phases)).toEqual(new Set(["PreOpen", "Continuous", "AuctionInput", "AuctionNoCancel", "AuctionRandomClose", "Closed"]));
    const stp = commands.flatMap((c) => ("stp" in c ? [c.stp] : []));
    expect(new Set(stp)).toEqual(new Set(["CancelResting", "CancelAggressing", "CancelBoth", "DecrementAndCancel"]));
    const amends = commands.flatMap((c) => (c.type === "Amend" ? [`${"newPrice" in c ? "price" : ""}${"newQty" in c ? "qty" : ""}${"newTotalQty" in c ? "whole" : ""}`] : []));
    expect(new Set(amends)).toEqual(new Set(["price", "qty", "priceqty", "whole", "pricewhole"]));
    const withStp = commands.flatMap((c) => ("stp" in c ? [c.type] : []));
    expect(new Set(withStp)).toEqual(new Set(["NewLimit", "NewMarket", "NewIOC", "NewFOK"]));
    expect(commands.every((c) => c.type !== "ConfigSet" || c.config.overrides?.length !== 0)).toBe(true);
    const configKeys = commands.flatMap((c) => (c.type === "ConfigSet" ? Object.keys(c.config) : []));
    expect(new Set(configKeys)).toEqual(new Set(["collarTicks", "maxOrderQty", "maxAbsPosition", "overrides"]));
  });

  it("a step has exactly the settings of its kind, over their whole range", () => {
    const steps = plans.flatMap((p) => p.steps);
    const fields = { submit: ["command", "kind"], snapshot: ["kind"], restart: ["kind"], crash: ["keep", "kind"], failFsync: ["kind", "nth"], flip: ["at", "bit", "file", "kind", "target"] };
    for (const s of steps) expect(Object.keys(s).sort()).toEqual(fields[s.kind]);
    expect([...new Set(steps.flatMap((s) => (s.kind === "failFsync" ? [s.nth] : [])))].sort()).toEqual([1, 2, 3]);
    expect([...new Set(steps.flatMap((s) => (s.kind === "flip" ? [s.bit] : [])))].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("the commands keep a market busy: most new orders are accepted, trades happen, auctions uncross with volume", () => {
    const seen = new Map<string, number>();
    const add = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
    let events = 0;
    for (const p of plans) {
      let state = initialState();
      let seq = 0;
      for (const s of p.steps) {
        if (s.kind !== "submit") continue;
        const r = stepInPlace(state, { seq: ++seq as SeqNo, ts: 0, command: s.command });
        state = r.state;
        events++;
        add(state.phase.kind);
        if (s.command.type.startsWith("New")) add(r.outputs.some((o) => o.type === "Accepted") ? "new order accepted" : "new order refused");
        for (const o of r.outputs) add(o.type === "Uncrossed" ? (s.command.type === "PhaseChange" ? "closed by hand" : "closed by itself") + (o.volume > 0 ? " with volume" : "") : o.type);
      }
    }
    const share = (what: string) => (seen.get(what) ?? 0) / events;
    expect(share("Continuous")).toBeGreaterThan(0.45);
    expect(share("ClosingAuction")).toBeGreaterThan(0.2);
    expect(share("PreOpen") + share("Closed")).toBeLessThan(0.12);
    expect(share("new order accepted")).toBeGreaterThan(1.5 * share("new order refused"));
    expect(share("Fill")).toBeGreaterThan(0.1);
    expect(seen.get("closed by hand with volume") ?? 0).toBeGreaterThan(5);
    expect(seen.get("closed by itself with volume") ?? 0).toBeGreaterThan(5);
  });

  it("new orders have fresh ids, except the duplicates; cancels and amends point at earlier ids or an unknown one", () => {
    let far = 0;
    let back = 0;
    let duplicates = 0;
    for (const p of plans.slice(0, 20)) {
      let last = 0;
      for (const s of p.steps) {
        if (s.kind !== "submit" || !("orderId" in s.command)) continue;
        const id = s.command.orderId;
        const pointsBack = (id <= last && id > last - 30) || id === 1_000_000;
        if (pointsBack) id === 1_000_000 ? far++ : back++;
        if (s.command.type === "Cancel" || s.command.type === "Amend") expect(pointsBack).toBe(true);
        else if (id === last + 1) last = id;
        else {
          expect(s.command.type === "NewLimit" && pointsBack).toBe(true);
          duplicates++;
        }
      }
      expect(last).toBeGreaterThan(20);
    }
    expect(back).toBeGreaterThan(10 * far);
    expect([far > 0, duplicates > 0]).toEqual([true, true]);
  });

  it("steps and settings print in a readable form", () => {
    const config: EngineCommand = { type: "ConfigSet", config: { maxOrderQty: 3 } };
    const steps: SimStep[] = [
      { kind: "submit", command: cancel(4) },
      { kind: "submit", command: config },
      { kind: "snapshot" },
      { kind: "crash", keep: "none" },
      { kind: "crash", keep: 17 },
      { kind: "failFsync", nth: 2 },
      { kind: "flip", target: "log", file: 1, at: 55, bit: 3 },
      { kind: "flip", target: "snapshot", file: 1, at: 55, bit: 3 },
      { kind: "restart" },
    ];
    expect(steps.map(showStep)).toMatchInlineSnapshot(`
      [
        "submit {"type":"Cancel","orderId":4}",
        "submit {"type":"ConfigSet","config":{"maxOrderQty":3}}",
        "snapshot",
        "power cut (unsynced tail kept: none)",
        "power cut (unsynced tail kept: 17)",
        "make fsync number 2 from now fail",
        "flip bit 3 at 55 of the log",
        "flip bit 3 at 55 of the snapshot number 1",
        "restart",
      ]
    `);
    const plan = (p: Partial<SimPlan>): SimPlan => ({ seed: 1, durability: { kind: "none" }, snapshotEvery: undefined, steps: [], ...p });
    expect([plan({}), plan({ durability: { kind: "per-event" }, snapshotEvery: 5 }), plan({ durability: { kind: "batch", every: 4 } })].map(showSettings)).toMatchInlineSnapshot(`
      [
        "durability none, no periodic snapshots",
        "durability per-event, a snapshot every 5 event(s)",
        "durability batch:4, no periodic snapshots",
      ]
    `);
  });
});

describe("SimFileSystem", () => {
  it("fails exactly the n-th fsync from now, of a file or a directory, and reports it once", () => {
    const fs = new SimFileSystem();
    fs.create("d/a");
    fs.failFsync(3);
    fs.fsync("d/a");
    fs.fsyncDir("d");
    expect(fs.takeFailure()).toBe(false);
    expect(() => fs.fsync("d/a")).toThrow("injected fsync failure: fsync d/a");
    expect([fs.takeFailure(), fs.takeFailure()]).toEqual([true, false]);
    for (let i = 0; i < 5; i++) fs.fsync("d/a");
    fs.failFsync(1);
    expect(() => fs.fsyncDir("d")).toThrow("injected fsync failure: fsyncDir d");
    expect(fs.takeFailure()).toBe(true);
  });
});
