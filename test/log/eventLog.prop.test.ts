import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createEmptyLog, encodeEvent, FileLogWriter, MemoryLogWriter, parseLog, readLog } from "../../src/log/eventLog.js";
import { FakeClock, Sequencer } from "../../src/sequencer/sequencer.js";
import { checkCommands, commandsArb } from "../gen/commands.js";
import { buy, cancel, iocSell, marketBuy } from "../support/builders.js";

const dir = mkdtempSync(join(tmpdir(), "seq-log-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let fileNo = 0;
const freshFile = () => {
  const p = join(dir, `log-${fileNo++}.ndjson`);
  createEmptyLog(p);
  return p;
};

describe("sequencer", () => {
  it("assigns 1, 2, 3, ... and timestamps from the injected clock", () => {
    const log = new MemoryLogWriter();
    const s = new Sequencer(new FakeClock(1000, 5), log);
    const evs = [buy(1, 100, 1), cancel(1), marketBuy(2, 3)].map((c) => s.sequence(c));
    expect(evs.map((e) => [e.seq, e.ts])).toEqual([[1, 1000], [2, 1005], [3, 1010]]);
    expect(log.lines).toMatchInlineSnapshot(`
      [
        "{"v":3,"seq":1,"ts":1000,"command":{"type":"NewLimit","orderId":1,"participant":"P1","side":"Buy","price":100,"qty":1},"crc":"981c9dd3"}",
        "{"v":3,"seq":2,"ts":1005,"command":{"type":"Cancel","orderId":1},"crc":"2a41f77a"}",
        "{"v":3,"seq":3,"ts":1010,"command":{"type":"NewMarket","orderId":2,"participant":"P1","side":"Buy","qty":3},"crc":"e8e47c77"}",
      ]
    `);
  });
});

describe("event log round trip (property)", () => {
  it("commands -> sequencer -> file -> reader -> identical commands", () => {
    checkCommands(commandsArb(), (cmds) => {
      const path = freshFile();
      const seq = new Sequencer(new FakeClock(0, 3), new FileLogWriter(path));
      const written = cmds.map((c) => seq.sequence(c));
      const back = readLog(path);
      if (!back.ok) throw new Error(back.error.join("\n"));
      expect(back.value).toEqual(written);
      expect(back.value.map((e) => e.command)).toEqual(cmds);
    });
  });

  it("appending never rewrites earlier lines", () => {
    const path = freshFile();
    const seq = new Sequencer(new FakeClock(), new FileLogWriter(path));
    seq.sequence(buy(1, 100, 1));
    seq.sequence(iocSell(2, 99, 1));
    const before = readFileSync(path, "utf8");
    seq.sequence(cancel(1));
    const after = readFileSync(path, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(after.split("\n").filter(Boolean)).toHaveLength(3);
  });
});

describe("log reader rejects bad lines, with line numbers", () => {
  const good = encodeEvent({ seq: 1 as never, ts: 0, command: buy(1, 100, 1) });

  it("reports every bad line", () => {
    const text = [
      good,
      "{not json",
      '{"seq":3,"ts":0,"command":{"type":"Teleport","orderId":1}}',
      '{"seq":4,"ts":0,"command":{"type":"NewLimit","orderId":2,"side":"Buy","price":100,"qty":0}}',
      '{"seq":5,"ts":0,"command":{"type":"NewLimit","orderId":3,"side":"Buy","price":100.5,"qty":1}}',
      '{"seq":6,"ts":0,"command":{"type":"Cancel","orderId":1,"price":5}}',
      '{"seq":0,"ts":0,"command":{"type":"Cancel","orderId":1}}',
      '{"seq":8,"ts":1.5,"command":{"type":"Cancel","orderId":1}}',
      '{"seq":9,"ts":0,"command":{"type":"NewMarket","orderId":4,"side":"Up","qty":1}}',
      "",
      '{"seq":11,"ts":0,"command":{"type":"Cancel","orderId":1},"extra":true}',
      "",
    ].join("\n");
    const r = parseLog(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchInlineSnapshot(`
      [
        "line 2: not valid JSON",
        "line 3: command: unknown type "Teleport"",
        "line 4: command: invalid qty: 0 (must be a positive integer)",
        "line 5: command: invalid price: 100.5 (must be a positive integer)",
        "line 6: command: unexpected field(s): price",
        "line 7: seq must start at 1",
        "line 8: ts must be an integer",
        "line 9: command: side must be "Buy" or "Sell"",
        "line 10: empty line",
        "line 11: unexpected field(s): extra",
      ]
    `);
  });

  it("reports bad shapes, bad types and several fields at once (mutation-testing gaps)", () => {
    const text = [
      "[]",
      "5",
      "null",
      "   ",
      '{"seq":"1","ts":0,"command":{"type":"Cancel","orderId":1}}',
      '{"seq":-1,"ts":0,"command":{"type":"Cancel","orderId":1}}',
      '{"seq":7,"ts":0,"command":5}',
      '{"seq":8,"ts":0,"command":{"type":"Cancel","orderId":0}}',
      '{"seq":9,"ts":0,"command":{"type":"Cancel","orderId":"1"}}',
      '{"seq":10,"ts":0,"command":{"type":"toString","orderId":1}}',
      '{"seq":11,"ts":0,"command":{"type":"__proto__","orderId":1}}',
      '{"seq":12,"ts":0,"command":{"type":"Cancel","orderId":1},"a":1,"b":2}',
      '{"seq":13,"ts":0,"command":{"type":"Cancel","orderId":1,"a":1,"b":2}}',
      '{"v":2,"seq":14}',
      '{"v":2,"seq":15,"ts":0,"command":{"type":"NewLimit","orderId":3,"side":"Buy"}}',
      "",
    ].join("\n");
    const r = parseLog(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchInlineSnapshot(`
      [
        "line 1: record is not an object",
        "line 2: record is not an object",
        "line 3: record is not an object",
        "line 4: empty line",
        "line 5: seq must be a number",
        "line 6: invalid seqNo: -1 (must be a non-negative integer)",
        "line 7: command: not an object",
        "line 8: command: invalid orderId: 0 (must be a positive integer)",
        "line 9: command: expected a number, got "1"",
        "line 10: command: unknown type "toString"",
        "line 11: command: unknown type "__proto__"",
        "line 12: unexpected field(s): a, b",
        "line 13: command: unexpected field(s): a, b",
        "line 14: missing field(s): ts, command",
        "line 15: command: missing field(s): participant, price, qty",
      ]
    `);
  });

  it("accepts a valid log with a trailing newline", () => {
    const r = parseLog(good + "\n");
    expect(r.ok && r.value.length).toBe(1);
  });
});
