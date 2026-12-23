// The simulator itself (D48): does it do what a plan says, do the faults really happen, and does it
// notice when the exchange is broken? A check that never fails would prove nothing, so each kind of
// check is shown to fail on an exchange that is broken on purpose.

import { afterEach, describe, expect, it, vi } from "vitest";
import { OrderBook } from "../../src/book/orderBook.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { encodeEvent, FileLogWriter } from "../../src/log/eventLog.js";
import { CUT_PREFIX, DamagedLogError, LOG_NAME } from "../../src/storage/recovery.js";
import { planFor, type SimPlan, type SimStep } from "../../src/sim/plan.js";
import { SimFileSystem } from "../../src/sim/simFs.js";
import { shrink } from "../../src/sim/shrink.js";
import { addStats, NO_STATS, showStats, simulate } from "../../src/sim/simulator.js";
import type { EngineCommand, SeqNo } from "../../src/domain/types.js";
import { buy, sell } from "../support/builders.js";

const submit = (command: EngineCommand): SimStep => ({ kind: "submit", command });
const orders = (n: number): SimStep[] => Array.from({ length: n }, (_, i) => submit(buy(i + 1, 100, 1)));
/** Characters that the records of `orders(n)` take in the log. */
const logLength = (n: number): number =>
  Array.from({ length: n }, (_, i) => encodeEvent({ seq: (i + 1) as SeqNo, ts: i + 1, command: buy(i + 1, 100, 1) }).length + 1).reduce((a, b) => a + b, 0);
const plan = (steps: SimStep[], p: Partial<SimPlan> = {}): SimPlan => ({ seed: 1, durability: { kind: "per-event" }, snapshotEvery: undefined, steps, ...p });
const powerCut = (keep: "none" | "all" | number = "none"): SimStep => ({ kind: "crash", keep });
const flipLog = (at: number, bit = 0): SimStep => ({ kind: "flip", target: "log", file: 0, at, bit });
const flipSnapshot = (file: number, at = 30): SimStep => ({ kind: "flip", target: "snapshot", file, at, bit: 0 });

function traceOf(p: SimPlan): string {
  const lines: string[] = [];
  const r = simulate(p, (l) => lines.push(l));
  expect(r.failure).toBeUndefined();
  return lines.filter((l) => !/^ +\d+ {2}submit/.test(l)).join("\n");
}

describe("a run follows its plan", () => {
  it("batch:3, power cut: the last two of five events may be lost, then the log goes on", () => {
    const steps = [submit({ type: "ConfigSet", config: {} }), ...orders(4), powerCut(), submit(sell(9, 100, 2))];
    expect(traceOf(plan(steps, { durability: { kind: "batch", every: 3 } }))).toMatchInlineSnapshot(`
      "        recovered 0 of 0 events, from empty
              seq 1: no output
              seq 2: Accepted
              seq 3: Accepted
              seq 4: Accepted
              seq 5: Accepted
           6  power cut (unsynced tail kept: none)
              3 of 5 records are on the disk
              recovered 3 of 5 events, from empty
              seq 4: Accepted, Fill, Fill
         end  restart and check
              recovered 4 of 4 events, from empty"
    `);
  });

  it("no fsync policy: only a snapshot protects events; a torn tail is cut", () => {
    expect(traceOf(plan([...orders(2), { kind: "snapshot" }, ...orders(2), powerCut(20)], { durability: { kind: "none" } }))).toMatchInlineSnapshot(`
      "        recovered 0 of 0 events, from empty
              seq 1: Accepted
              seq 2: Accepted
           3  snapshot
              wrote snap-000000000002.json
              seq 3: Rejected
              seq 4: Rejected
           6  power cut (unsynced tail kept: 20)
              2 of 4 records are on the disk
         end  restart and check
              recovered 2 of 4 events, from snap-000000000002.json, log cut: partial record at char 268"
    `);
  });

  it("a kill without a power cut loses nothing under any policy", () => {
    expect(traceOf(plan([...orders(3), { kind: "restart" }], { durability: { kind: "none" } }))).toMatchInlineSnapshot(`
      "        recovered 0 of 0 events, from empty
              seq 1: Accepted
              seq 2: Accepted
              seq 3: Accepted
           4  restart
              recovered 3 of 3 events, from empty
         end  restart and check
              recovered 3 of 3 events, from empty"
    `);
  });

  it("a flipped bit in the log cuts it there; a snapshot beyond the cut is not used", () => {
    expect(traceOf(plan([...orders(4), flipLog(150), { kind: "restart" }], { snapshotEvery: 3 }))).toMatchInlineSnapshot(`
      "        recovered 0 of 0 events, from empty
              seq 1: Accepted
              seq 2: Accepted
              seq 3: Accepted
              seq 4: Accepted
           5  flip bit 0 at 150 of the log
              log.ndjson: flipped a bit of char 150
           6  restart
              refused: sim/log.ndjson is damaged: record 2: checksum mismatch. No file was changed. The loss is accepted.
              recovered 1 of 4 events, from empty, log cut: record 2: checksum mismatch
              skipped snap-000000000003.json: lastSeq 3 is beyond the log (1 events)
         end  restart and check
              recovered 1 of 1 events, from empty"
    `);
  });

  it("flips do nothing while there is nothing to flip; a flipped snapshot is skipped", () => {
    expect(traceOf(plan([flipLog(3), flipSnapshot(2), { kind: "restart" }, flipLog(3), ...orders(4), flipSnapshot(3), flipSnapshot(2)], { snapshotEvery: 2 }))).toMatchInlineSnapshot(`
      "     1  flip bit 0 at 3 of the log
              nothing to flip yet
           2  flip bit 0 at 30 of the snapshot number 2
              nothing to flip yet
           3  restart
              recovered 0 of 0 events, from empty
           4  flip bit 0 at 3 of the log
              nothing to flip yet
              seq 1: Accepted
              seq 2: Accepted
              seq 3: Accepted
              seq 4: Accepted
           9  flip bit 0 at 30 of the snapshot number 3
              snap-000000000002.json: flipped a bit of char 30
          10  flip bit 0 at 30 of the snapshot number 2
              snap-000000000004.json: flipped a bit of char 30
         end  restart and check
              recovered 4 of 4 events, from empty
              skipped snap-000000000004.json: hash does not match the state
              skipped snap-000000000002.json: hash does not match the state"
    `);
  });

  it("a torn tail can be anything from nothing to all of it; any of the seven bits can flip", () => {
    const policy = { durability: { kind: "none" } } as const;
    const length = logLength(3);
    const kept = (keep: "all" | number) => /(\d of 3) records/.exec(traceOf(plan([...orders(3), powerCut(keep)], policy)))?.[1];
    expect([kept("all"), kept(length), kept(length - 1), kept(length + 1)]).toEqual(["3 of 3", "3 of 3", "2 of 3", "0 of 3"]);
    for (let bit = 0; bit <= 6; bit++) expect(traceOf(plan([...orders(2), flipLog(5, bit)])), `bit ${bit}`).toContain("recovered 0 of 2 events");
  });

  it("a failed fsync takes the exchange down, during a command, a snapshot, a start and at the end", () => {
    const fail = (nth: number): SimStep => ({ kind: "failFsync", nth });
    expect(traceOf(plan([fail(1), ...orders(1), ...orders(1), fail(1), submit(buy(2, 100, 1)), fail(3), { kind: "snapshot" }, { kind: "snapshot" }, fail(1)]))).toMatchInlineSnapshot(`
      "     1  make fsync number 1 from now fail
              fsync failed: the exchange is down
              recovered 0 of 0 events, from empty
              seq 1: Accepted
           4  make fsync number 1 from now fail
              fsync failed: the exchange is down
           6  make fsync number 3 from now fail
           7  snapshot
              recovered 2 of 2 events, from empty
              fsync failed: the exchange is down
           8  snapshot
              recovered 2 of 2 events, from empty
              wrote snap-000000000002.json
           9  make fsync number 1 from now fail
         end  restart and check
              fsync failed: the exchange is down
              recovered 2 of 2 events, from snap-000000000002.json"
    `);
  });

  it("adds up and prints what happened", () => {
    const a = simulate(plan([...orders(3), { kind: "snapshot" }, powerCut(), ...orders(1), flipLog(0), { kind: "failFsync", nth: 1 }, ...orders(1)])).stats;
    expect(a).toEqual({ events: 4, snapshots: 1, powerCuts: 1, fsyncFailures: 1, bitFlips: 1, recoveries: 3, fromSnapshot: 1, lost: 5 });
    expect(addStats(a, a)).toEqual({ events: 8, snapshots: 2, powerCuts: 2, fsyncFailures: 2, bitFlips: 2, recoveries: 6, fromSnapshot: 2, lost: 10 });
    expect(showStats(a)).toMatchInlineSnapshot(`"4 events, 1 power cuts, 1 failed fsyncs, 1 flipped bits, 3 recoveries (1 from a snapshot), 5 events lost where the policy or a flipped bit allows it"`);
  });
});

describe("the faults really happen", () => {
  it("every fault, every output type and recoveries from a snapshot occur within a few seeds", () => {
    const outputs = new Set<string>();
    let total = NO_STATS;
    for (let seed = 1; seed <= 60; seed++) {
      const r = simulate(planFor(seed), (l) => {
        const m = /^ +seq \d+: (.*)$/.exec(l);
        for (const o of (m?.[1] ?? "").split(", ")) outputs.add(o);
      });
      expect(r.failure).toBeUndefined();
      total = addStats(total, r.stats);
    }
    for (const [name, n] of Object.entries(total)) expect(n, name).toBeGreaterThan(50);
    for (const type of ["Accepted", "Rejected", "Fill", "Cancelled", "Reduced", "Amended", "PhaseChanged", "PhaseChangeRejected", "Uncrossed"]) {
      expect([...outputs], type).toContain(type);
    }
  });
});

describe("the simulator notices a broken exchange", () => {
  afterEach(() => vi.restoreAllMocks());
  const proto = DurableExchange.prototype;
  const { submit: goodSubmit, snapshot: goodSnapshot } = proto;
  const goodOpen = DurableExchange.open;

  /** The reasons of all failures over a few seeds while something is broken. */
  function reasons(): string {
    const found = new Set<string>();
    for (let seed = 1; seed <= 20; seed++) {
      const { failure } = simulate(planFor(seed, 120));
      if (failure !== undefined) found.add(failure.reason);
    }
    return [...found].join("\n");
  }

  it("wrong outputs, or the wrong event", () => {
    vi.spyOn(proto, "submit").mockImplementation(function (this: DurableExchange, c) {
      const r = goodSubmit.call(this, c);
      return { ...r, outputs: r.outputs.slice(0, 2) };
    });
    expect(reasons()).toMatch(/^seq \d+: outputs .* the oracle says /);
    vi.spyOn(proto, "submit").mockImplementation(function (this: DurableExchange, c) {
      const r = goodSubmit.call(this, c);
      return { ...r, event: { ...r.event, seq: (r.event.seq + 1) as SeqNo } };
    });
    expect(reasons()).toMatch(/^acknowledged .*"seq":2.* instead of .*"seq":1/);
  });

  it("a log that is never fsynced", () => {
    vi.spyOn(FileLogWriter.prototype, "flush").mockImplementation(() => {});
    const r = reasons();
    expect(r).toMatch(/lost acknowledged events: \d+ had to survive, the log holds \d+/);
    expect(r).toMatch(/snap-\d+\.json is ahead of the log, which holds \d+ records/);
  });

  it("an fsync failure that is swallowed", () => {
    const flush = FileLogWriter.prototype.flush;
    vi.spyOn(FileLogWriter.prototype, "flush").mockImplementation(function (this: FileLogWriter) {
      try {
        flush.call(this);
      } catch {
        return; // the bug: carry on as if nothing happened
      }
    });
    expect(reasons()).toContain("an fsync failed but the exchange carried on");
  });

  it("an exchange that works on after a failed fsync, or refuses but still writes to the log", () => {
    const failed = new Set<DurableExchange>();
    const spy = (second: (ex: DurableExchange, c: EngineCommand) => ReturnType<typeof goodSubmit>) =>
      vi.spyOn(proto, "submit").mockImplementation(function (this: DurableExchange, c) {
        if (failed.has(this)) return second(this, c);
        try {
          return goodSubmit.call(this, c);
        } catch (e) {
          failed.add(this);
          throw e;
        }
      });
    spy((_ex, command) => ({ event: { seq: 1 as SeqNo, ts: 0, command }, outputs: [] }));
    expect(reasons()).toBe("the exchange accepted a command after a failed fsync");
    // The real thing (BUG_DIARY B3): nothing remembers the failure, so the next command goes through.
    vi.spyOn(proto, "submit").mockImplementation(function (this: DurableExchange, c) {
      try {
        return goodSubmit.call(this, c);
      } catch (e) {
        Reflect.set(this, "stopped", false);
        throw e;
      }
    });
    expect(simulate(plan([{ kind: "failFsync", nth: 3 }, ...orders(1)])).failure?.reason).toBe("the exchange accepted a command after a failed fsync");
    let fs: Parameters<typeof goodOpen>[0] | undefined;
    vi.spyOn(DurableExchange, "open").mockImplementation((...args) => ((fs = args[0]), goodOpen(...args)));
    spy(() => {
      fs?.append(`sim/${LOG_NAME}`, "x");
      throw new Error("refused");
    });
    expect(reasons()).toBe("the exchange accepted a command after a failed fsync");
  });

  it("a recovery that drops a good record, or leaves something else in the log", () => {
    const log = `sim/${LOG_NAME}`;
    vi.spyOn(DurableExchange, "open").mockImplementation((fs, ...rest) => {
      const text = fs.read(log) ?? "";
      if (text.endsWith("\n")) fs.truncate(log, text.length - 1);
      return goodOpen(fs, ...rest);
    });
    expect(reasons()).toMatch(/^recovered \d+ events, but the log holds \d+ good records$/m);
    vi.spyOn(DurableExchange, "open").mockImplementation((fs, ...rest) => {
      const ex = goodOpen(fs, ...rest);
      fs.append(log, " ");
      return ex;
    });
    expect(reasons()).toBe("the log after recovery is not exactly records 1 to 0");
  });

  it("a book restored without its owners or its filled quantities", () => {
    const restore = OrderBook.restore;
    vi.spyOn(OrderBook, "restore").mockImplementation((r) => restore({ ...r, filled: new Map() }));
    // the snapshot's own check refuses such a book, so break the state after recovery instead
    expect(reasons()).toBe("");
    vi.restoreAllMocks();
    const broken = (method: "ownerList" | "filledList") =>
      vi.spyOn(DurableExchange, "open").mockImplementation((...args) => {
        const ex = goodOpen(...args);
        ex.current().book[method] = () => [];
        return ex;
      });
    broken("ownerList");
    expect(reasons()).toMatch(/^order owners at seq \d+ differs from the oracle: \[\], expected \[\[/);
    broken("filledList");
    expect(reasons()).toMatch(/^filled quantities at seq \d+ differs from the oracle: \[\], expected \[\[/);
  });

  it("a state that drifts away although every output was right", () => {
    vi.spyOn(proto, "current").mockImplementation(function (this: DurableExchange) {
      const s = this.recovered.state;
      return { ...s, lastSeq: 77 as SeqNo };
    });
    expect(reasons()).toMatch(/^state hash at seq 77 differs from the oracle: /);
  });

  it("a wrong state right after the last recovery, and one that a restart would repair", () => {
    const drift = (when: (ex: DurableExchange) => boolean) =>
      vi.spyOn(proto, "current").mockImplementation(function (this: DurableExchange) {
        const s = this.recovered.state;
        return when(this) ? { ...s, lastSeq: 77 as SeqNo } : s;
      });
    drift(() => true);
    expect(simulate(plan([])).failure).toMatchObject({ step: 1, reason: expect.stringMatching(/^state hash at seq 77/) });
    const worked = new Set<DurableExchange>();
    drift((ex) => worked.has(ex));
    vi.spyOn(proto, "submit").mockImplementation(function (this: DurableExchange, c) {
      worked.add(this);
      return goodSubmit.call(this, c);
    });
    expect(simulate(plan([...orders(1), { kind: "restart" }])).failure).toMatchObject({ step: 2, reason: expect.stringMatching(/^state hash at seq 77/) });
  });

  it("one event more lost than the policy allows", () => {
    vi.spyOn(DurableExchange, "open").mockImplementation((fs, dir, clock) => goodOpen(fs, dir, clock, { durability: { kind: "batch", every: 4 } }));
    const p = plan([...orders(3), powerCut()], { durability: { kind: "batch", every: 3 } });
    expect(simulate(p).failure?.reason).toBe("lost acknowledged events: 1 had to survive, the log holds 0");
    expect(simulate({ ...p, durability: { kind: "batch", every: 4 } }).failure).toBeUndefined();
  });

  it("a periodic snapshot that was not taken: its events must survive even without an fsync policy", () => {
    vi.spyOn(proto, "snapshot").mockImplementation(() => "");
    const p = plan([...orders(5), powerCut()], { durability: { kind: "none" }, snapshotEvery: 2 });
    expect(simulate(p).failure?.reason).toBe("lost acknowledged events: 4 had to survive, the log holds 0");
  });

  it("a recovery that does not make what it returns durable (BUG_DIARY B5)", () => {
    const fsync = SimFileSystem.prototype.fsync;
    vi.spyOn(DurableExchange, "open").mockImplementation((...args) => {
      const spy = vi.spyOn(SimFileSystem.prototype, "fsync").mockImplementation(() => {});
      try {
        return goodOpen(...args);
      } finally {
        spy.mockImplementation(function (this: SimFileSystem, path) {
          fsync.call(this, path);
        });
      }
    });
    const p = plan([...orders(2), { kind: "restart" }, powerCut()], { durability: { kind: "none" } });
    expect(simulate(p).failure).toEqual({ step: 5, reason: "lost acknowledged events: 2 had to survive, the log holds 0" });
  });

  it("lost events next to a flipped bit: only the damaged record and those after it are excused", () => {
    vi.spyOn(FileLogWriter.prototype, "flush").mockImplementation(() => {});
    const start = logLength(3);
    expect(simulate(plan([...orders(4), flipLog(start), powerCut()])).failure?.reason).toBe("lost acknowledged events: 3 had to survive, the log holds 0");
    expect(simulate(plan([...orders(2), { kind: "snapshot" }, flipSnapshot(0, 0), powerCut()])).failure?.reason).toContain("is ahead of the log");
  });

  it("a damaged log that is opened without a word (BUG_DIARY B14), wherever the damage is", () => {
    vi.spyOn(DurableExchange, "open").mockImplementation((fs, dir, clock, o) => goodOpen(fs, dir, clock, { ...o, acceptLoss: true }));
    const reason = "the log is damaged, but the exchange did not refuse it";
    const [from, to] = [logLength(3), logLength(4)]; // the last record; its last character is the newline
    for (const at of [0, from - 1, from, from + 40, to - 1]) expect(simulate(plan([...orders(4), flipLog(at)])).failure, String(at)).toEqual({ step: 6, reason });
    expect(simulate(plan([...orders(2), { kind: "snapshot" }, flipLog(logLength(1) + 9), powerCut()])).failure).toEqual({ step: 6, reason });
    expect(simulate(plan([...orders(4), powerCut(9)], { durability: { kind: "none" } })).failure).toBeUndefined(); // no damage, only a torn end
    expect(reasons()).toBe(reason);
  });

  it("two damaged places in the last record, one of them the newline, look like a write that was cut short: both answers are right", () => {
    const steps = [...orders(2), flipLog(logLength(2) - 1), flipLog(logLength(2) - 60)];
    expect(simulate(plan(steps)).failure).toBeUndefined();
    vi.spyOn(DurableExchange, "open").mockImplementation((fs, dir, clock, o) => {
      if (o.acceptLoss !== true && (fs.read(`sim/${LOG_NAME}`) ?? "") !== "") throw new DamagedLogError("asks");
      return goodOpen(fs, dir, clock, o);
    });
    expect(simulate(plan(steps)).failure).toBeUndefined();
  });

  it("a log that is refused although nothing has damaged it", () => {
    vi.spyOn(DurableExchange, "open").mockImplementation((fs, dir, clock, o) => {
      if (o.acceptLoss !== true && (fs.read(`sim/${LOG_NAME}`) ?? "") !== "") throw new DamagedLogError("no reason");
      return goodOpen(fs, dir, clock, o);
    });
    expect(simulate(plan(orders(1))).failure).toEqual({ step: 2, reason: "the exchange refused a log that nothing has damaged: no reason" });
    expect(simulate(plan([...orders(2), flipSnapshot(0)], { snapshotEvery: 1 })).failure?.reason).toContain("the exchange refused a log that nothing has damaged");
  });

  it("a refusal that changes a file", () => {
    vi.spyOn(DurableExchange, "open").mockImplementation((fs, dir, clock, o) => {
      try {
        return goodOpen(fs, dir, clock, o);
      } catch (e) {
        if (e instanceof DamagedLogError) fs.create("sim/note");
        throw e;
      }
    });
    expect(simulate(plan([...orders(2), flipLog(5)])).failure).toEqual({ step: 4, reason: "the exchange refused the log, but changed a file" });
  });

  it("an end that is cut off and not kept, or kept under a name that a power cut takes away", () => {
    const steps = [...orders(3), powerCut(20)];
    const torn = plan(steps, { durability: { kind: "none" } });
    const damaged = plan([...orders(3), flipLog(5)]);
    expect([simulate(torn).failure, simulate(damaged).failure]).toEqual([undefined, undefined]);
    vi.spyOn(SimFileSystem.prototype, "copyEnd").mockImplementation(function (this: SimFileSystem, _from, _start, to) {
      this.create(to);
    });
    expect(simulate(torn).failure).toEqual({ step: 5, reason: "recovery cut 20 characters off the log and did not keep them" });
    expect(simulate(damaged).failure?.reason).toBe(`recovery cut ${logLength(3)} characters off the log and did not keep them`);
    vi.restoreAllMocks();
    // The real thing (BUG_DIARY B20): the log is cut before the name of the other file is on the disk, and then the process dies.
    const { rename, fsyncDir, truncate } = SimFileSystem.prototype;
    let forKept = false;
    vi.spyOn(SimFileSystem.prototype, "rename").mockImplementation(function (this: SimFileSystem, from, to) {
      forKept = to.includes(CUT_PREFIX);
      rename.call(this, from, to);
    });
    vi.spyOn(SimFileSystem.prototype, "fsyncDir").mockImplementation(function (this: SimFileSystem, dir) {
      if (!forKept) fsyncDir.call(this, dir);
      forKept = false;
    });
    vi.spyOn(SimFileSystem.prototype, "truncate").mockImplementation(function (this: SimFileSystem, path, length) {
      truncate.call(this, path, length);
      this.failFsync(1);
    });
    expect(simulate(torn).failure?.reason).toBe("recovery cut 20 characters off the log and did not keep them");
  });

  it("a snapshot under the wrong name", () => {
    vi.spyOn(proto, "snapshot").mockImplementation(function (this: DurableExchange) {
      goodSnapshot.call(this);
      return "snap-9.json";
    });
    expect(reasons()).toMatch(/^wrote snap-9\.json after \d+ events/);
  });

  it("any other exception; the result names the step, and the trace ends with the violation", () => {
    vi.spyOn(proto, "submit").mockImplementation(function (this: DurableExchange, c) {
      if (c.type === "Cancel") throw new Error("boom");
      return goodSubmit.call(this, c);
    });
    const lines: string[] = [];
    const cancel: SimStep = submit({ type: "Cancel", orderId: buy(1, 1, 1).orderId });
    expect(simulate(plan([...orders(2), cancel, ...orders(1)]), (l) => lines.push(l)).failure).toEqual({ step: 3, reason: "unexpected error: boom" });
    expect(lines.at(-1)).toBe("        VIOLATION: unexpected error: boom");
    vi.spyOn(proto, "submit").mockImplementation(() => {
      throw "text"; // not an Error
    });
    expect(simulate(plan(orders(1))).failure).toEqual({ step: 1, reason: "unexpected error: text" });
  });

  it("a failure in the last check is reported one step after the plan", () => {
    vi.spyOn(FileLogWriter.prototype, "flush").mockImplementation(() => {});
    expect(simulate(plan([...orders(2), powerCut()])).failure).toEqual({ step: 4, reason: "lost acknowledged events: 2 had to survive, the log holds 0" });
  });

  it("a failing plan shrinks to steps that are all needed", () => {
    vi.spyOn(FileLogWriter.prototype, "flush").mockImplementation(() => {});
    const failing = plan([...orders(6), powerCut(), ...orders(6)]);
    expect(shrink(failing).steps.map((s) => s.kind)).toEqual(["submit", "crash"]);
  });
});
