// Log format versions (D22): the writer always writes v2; the reader also accepts v1.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { encodeEvent, LEGACY_PARTICIPANT, parseEventLine, parseLog, readLog } from "../../src/log/eventLog.js";
import { firstMismatch, replay, type Checkpoint } from "../../src/replay/replay.js";
import { FakeClock, Sequencer } from "../../src/sequencer/sequencer.js";
import { MemoryLogWriter } from "../../src/log/eventLog.js";
import { checkCommands, commandsArb } from "../gen/commands.js";
import { buy, fokSell, marketSell, postBuy } from "../support/builders.js";

const readCheckpoints = (path: string): Checkpoint[] =>
  readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Checkpoint);

describe("v1 records are still read", () => {
  it("a v1 line becomes an order of the legacy participant", () => {
    const r = parseEventLine('{"seq":1,"ts":5,"command":{"type":"NewLimit","orderId":1,"side":"Buy","price":100,"qty":2}}');
    expect(r).toEqual({ ok: true, value: { seq: 1, ts: 5, command: { type: "NewLimit", orderId: 1, participant: LEGACY_PARTICIPANT, side: "Buy", price: 100, qty: 2 } } });
  });

  it("v1 and v2 problems are reported with line numbers", () => {
    const text = [
      '{"seq":1,"ts":0,"command":{"type":"NewLimit","orderId":1,"participant":"P1","side":"Buy","price":100,"qty":1}}',
      '{"v":2,"seq":2,"ts":0,"command":{"type":"NewLimit","orderId":2,"side":"Buy","price":100,"qty":1}}',
      '{"v":2,"seq":3,"ts":0,"command":{"type":"NewMarket","orderId":3,"participant":"","side":"Buy","qty":1}}',
      '{"v":9,"seq":4,"ts":0,"command":{"type":"Cancel","orderId":1}}',
      '{"v":1,"seq":5,"ts":0,"command":{"type":"Cancel","orderId":1}}',
      '{"v":2,"ts":0,"command":{"type":"Cancel","orderId":1}}',
      '{"v":2,"seq":7,"ts":0,"command":{"type":"NewMarket","orderId":3,"participant":7,"side":"Buy","qty":1}}',
      "",
    ].join("\n");
    const r = parseLog(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchInlineSnapshot(`
      [
        "line 1: command: unexpected field(s): participant",
        "line 2: command: missing field(s): participant",
        "line 3: command: invalid participant: "" (1-32 chars: letters, digits, space, _ . -; no space at the ends)",
        "line 4: unsupported log version 9",
        "line 5: v1 records have no "v" field",
        "line 6: missing field(s): seq",
        "line 7: command: participant must be a string",
      ]
    `);
  });

  it("examples/sample.ndjson (v1) still loads and replays to the regenerated checkpoints", () => {
    const events = readLog("examples/sample.ndjson");
    expect(events.ok && events.value.length).toBe(200);
    if (events.ok) expect(events.value.every((e) => e.command.type === "Cancel" || e.command.participant === LEGACY_PARTICIPANT)).toBe(true);
    const r = replay("examples/sample.ndjson", { checkpointEvery: 25 });
    const expected = readCheckpoints("examples/sample.checkpoints.ndjson");
    expect(expected).toHaveLength(8);
    expect(firstMismatch(expected, r.checkpoints)).toBeUndefined();
  });

  it("the old v1-hash checkpoint file is kept (renamed), and the new hash format differs from it", () => {
    const old = readCheckpoints("examples/sample.checkpoints.v1.ndjson");
    expect(old).toHaveLength(8);
    expect(firstMismatch(old, replay("examples/sample.ndjson", { checkpointEvery: 25 }).checkpoints)).toContain("hash mismatch");
  });
});

describe("v2 is what the writer writes", () => {
  it("every record starts with v:2 and round-trips (property)", () => {
    checkCommands(commandsArb(), (cmds) => {
      const log = new MemoryLogWriter();
      const seq = new Sequencer(new FakeClock(0, 2), log);
      const written = cmds.map((c) => seq.sequence(c));
      expect(log.lines.every((l) => l.startsWith('{"v":2,'))).toBe(true);
      const back = parseLog(log.text());
      if (!back.ok) throw new Error(back.error.join("\n"));
      expect(back.value).toEqual(written);
    });
  });

  it("a v1 event re-encoded is written as v2 with the legacy participant", () => {
    const r = parseEventLine('{"seq":3,"ts":1,"command":{"type":"NewMarket","orderId":4,"side":"Sell","qty":2}}');
    if (!r.ok) throw new Error(r.error);
    expect(encodeEvent(r.value)).toBe('{"v":2,"seq":3,"ts":1,"command":{"type":"NewMarket","orderId":4,"participant":"legacy","side":"Sell","qty":2}}');
    expect(encodeEvent({ seq: 1 as never, ts: 0, command: buy(1, 100, 1, "alice") })).toContain('"participant":"alice"');
    expect(encodeEvent({ seq: 1 as never, ts: 0, command: marketSell(2, 1, "bob") })).toContain('"participant":"bob"');
  });
});

describe("FOK and post-only in the log (D27, D28)", () => {
  it("postOnly is written only when set; NewFOK has the IOC fields", () => {
    const lines = [postBuy(1, 100, 2, "alice"), buy(2, 100, 2, "alice"), fokSell(3, 99, 4, "bob")].map((c, i) =>
      encodeEvent({ seq: (i + 1) as never, ts: 0, command: c }),
    );
    expect(lines).toMatchInlineSnapshot(`
      [
        "{"v":2,"seq":1,"ts":0,"command":{"type":"NewLimit","orderId":1,"participant":"alice","side":"Buy","price":100,"qty":2,"postOnly":true}}",
        "{"v":2,"seq":2,"ts":0,"command":{"type":"NewLimit","orderId":2,"participant":"alice","side":"Buy","price":100,"qty":2}}",
        "{"v":2,"seq":3,"ts":0,"command":{"type":"NewFOK","orderId":3,"participant":"bob","side":"Sell","price":99,"qty":4}}",
      ]
    `);
    const back = parseLog(lines.join("\n"));
    expect(back.ok && back.value.map((e) => e.command)).toEqual([postBuy(1, 100, 2, "alice"), buy(2, 100, 2, "alice"), fokSell(3, 99, 4, "bob")]);
  });

  it("rejects postOnly other than true, and FOK or postOnly in a v1 record", () => {
    const r = parseLog(
      [
        '{"v":2,"seq":1,"ts":0,"command":{"type":"NewLimit","orderId":1,"participant":"a","side":"Buy","price":1,"qty":1,"postOnly":false}}',
        '{"seq":2,"ts":0,"command":{"type":"NewFOK","orderId":2,"side":"Buy","price":1,"qty":1}}',
        '{"seq":3,"ts":0,"command":{"type":"NewLimit","orderId":3,"side":"Buy","price":1,"qty":1,"postOnly":true}}',
        '{"v":2,"seq":4,"ts":0,"command":{"type":"NewIOC","orderId":4,"participant":"a","side":"Buy","price":1,"qty":1,"postOnly":true}}',
        "",
      ].join("\n"),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchInlineSnapshot(`
      [
        "line 1: command: postOnly must be true when present",
        "line 2: command: unknown type "NewFOK"",
        "line 3: command: unexpected field(s): postOnly",
        "line 4: command: unexpected field(s): postOnly",
      ]
    `);
  });
});
