// Log format versions (D22, D38): the writer always writes v3; the reader also accepts v1 and v2.

import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { crc32 } from "../../src/log/crc32.js";
import { encodeEvent, encodeEventV2, LEGACY_PARTICIPANT, parseEventLine, parseLog, readLog } from "../../src/log/eventLog.js";
import { canonicalReplay } from "../../src/replay/canonical.js";
import { firstMismatch, replay, type Checkpoint } from "../../src/replay/replay.js";
import { FakeClock, Sequencer } from "../../src/sequencer/sequencer.js";
import { MemoryLogWriter } from "../../src/log/eventLog.js";
import { checkCommands, commandsArb, engineCommandsArb } from "../gen/commands.js";
import { amend, amendWhole, buy, cancel, cancelAll, cancelEverybody, disable, enable, fokSell, halt, marketSell, must, operatorCancels, postBuy, resume, who, withStp } from "../support/builders.js";
import { ref, type EngineCommand } from "../../src/domain/types.js";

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
    if (events.ok) expect(events.value.every((e) => !("participant" in e.command) || e.command.participant === LEGACY_PARTICIPANT)).toBe(true);
    const r = replay("examples/sample.ndjson", { checkpointEvery: 25 });
    const expected = readCheckpoints("examples/sample.checkpoints.ndjson");
    expect(expected).toHaveLength(8);
    expect(firstMismatch(expected, r.checkpoints)).toBeUndefined();
  });

  it("the v3-hash checkpoint file is kept too, and the current hash format differs from it", () => {
    const old = readCheckpoints("examples/sample.checkpoints.v3.ndjson");
    expect(old).toHaveLength(8);
    expect(firstMismatch(old, replay("examples/sample.ndjson", { checkpointEvery: 25 }).checkpoints)).toContain("hash mismatch");
  });

  it("the v2-hash checkpoint file is kept too, and the current hash format differs from it", () => {
    const old = readCheckpoints("examples/sample.checkpoints.v2.ndjson");
    expect(old).toHaveLength(8);
    expect(firstMismatch(old, replay("examples/sample.ndjson", { checkpointEvery: 25 }).checkpoints)).toContain("hash mismatch");
  });

  it("the old v1-hash checkpoint file is kept (renamed), and the new hash format differs from it", () => {
    const old = readCheckpoints("examples/sample.checkpoints.v1.ndjson");
    expect(old).toHaveLength(8);
    expect(firstMismatch(old, replay("examples/sample.ndjson", { checkpointEvery: 25 }).checkpoints)).toContain("hash mismatch");
  });
});

describe("v2 encoding (the body of every v3 record)", () => {
  it("every record the writer writes is v3 with a checksum, and round-trips (property)", () => {
    checkCommands(commandsArb(), (cmds) => {
      const log = new MemoryLogWriter();
      const seq = new Sequencer(new FakeClock(0, 2), log);
      const written = cmds.map((c) => seq.sequence(c));
      expect(log.lines.every((l) => l.startsWith('{"v":3,') && /,"crc":"[0-9a-f]{8}"\}$/.test(l))).toBe(true);
      const back = parseLog(log.text());
      if (!back.ok) throw new Error(back.error.join("\n"));
      expect(back.value).toEqual(written);
    });
  });

  it("a v1 event re-encoded is written as v2 with the legacy participant", () => {
    const r = parseEventLine('{"seq":3,"ts":1,"command":{"type":"NewMarket","orderId":4,"side":"Sell","qty":2}}');
    if (!r.ok) throw new Error(r.error);
    expect(encodeEventV2(r.value)).toBe('{"v":2,"seq":3,"ts":1,"command":{"type":"NewMarket","orderId":4,"participant":"legacy","side":"Sell","qty":2}}');
    expect(encodeEventV2({ seq: 1 as never, ts: 0, command: buy(1, 100, 1, "alice") })).toContain('"participant":"alice"');
    expect(encodeEvent({ seq: 1 as never, ts: 0, command: marketSell(2, 1, "bob") })).toContain('"participant":"bob"');
  });
});

describe("FOK and post-only in the log (D27, D28)", () => {
  it("postOnly is written only when set; NewFOK has the IOC fields", () => {
    const lines = [postBuy(1, 100, 2, "alice"), buy(2, 100, 2, "alice"), fokSell(3, 99, 4, "bob")].map((c, i) =>
      encodeEventV2({ seq: (i + 1) as never, ts: 0, command: c }),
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

describe("Amend and stp in the log (D29, D30)", () => {
  it("Amend writes only the fields it has; stp is written only when set", () => {
    const cmds = [amend(1, { price: 101 }), amend(2, { qty: 3 }), amend(3, { price: 99, qty: 1 }), withStp(buy(4, 100, 1, "alice"), "DecrementAndCancel")];
    const lines = cmds.map((c, i) => encodeEventV2({ seq: (i + 1) as never, ts: 0, command: c }));
    expect(lines).toMatchInlineSnapshot(`
      [
        "{"v":2,"seq":1,"ts":0,"command":{"type":"Amend","orderId":1,"newPrice":101}}",
        "{"v":2,"seq":2,"ts":0,"command":{"type":"Amend","orderId":2,"newQty":3}}",
        "{"v":2,"seq":3,"ts":0,"command":{"type":"Amend","orderId":3,"newPrice":99,"newQty":1}}",
        "{"v":2,"seq":4,"ts":0,"command":{"type":"NewLimit","orderId":4,"participant":"alice","side":"Buy","price":100,"qty":1,"stp":"DecrementAndCancel"}}",
      ]
    `);
    const back = parseLog(lines.join("\n"));
    expect(back.ok && back.value.map((e) => e.command)).toEqual(cmds);
  });

  it("an Amend that names the whole order has a field of its own, so every record says itself what its number means (D87)", () => {
    const cmds = [amendWhole(1, 10), amendWhole(1, 10, 101), amend(1, { qty: 10 })];
    const lines = cmds.map((c, i) => encodeEvent({ seq: (i + 1) as never, ts: 0, command: c }));
    expect(lines).toMatchInlineSnapshot(`
      [
        "{"v":3,"seq":1,"ts":0,"command":{"type":"Amend","orderId":1,"newTotalQty":10},"crc":"9ce2c163"}",
        "{"v":3,"seq":2,"ts":0,"command":{"type":"Amend","orderId":1,"newPrice":101,"newTotalQty":10},"crc":"8c03c52e"}",
        "{"v":3,"seq":3,"ts":0,"command":{"type":"Amend","orderId":1,"newQty":10},"crc":"b3f8ff9f"}",
      ]
    `);
    const back = parseLog(`${lines.join("\n")}\n`);
    expect(back.ok && back.value.map((e) => e.command)).toEqual(cmds);
    const wrong = ['"newTotalQty":10,"newQty":10', '"newTotalQty":0', '"newTotalQty":"10"', '"newTotalQty":1.5', '"newtotalqty":10'].map((fields, i) => `{"v":2,"seq":${i + 1},"ts":0,"command":{"type":"Amend","orderId":1,${fields}}}`);
    expect(parseLog(`${wrong.join("\n")}\n`)).toMatchInlineSnapshot(`
      {
        "error": [
          "line 1: command: Amend has newTotalQty or newQty, not both",
          "line 2: command: invalid qty: 0 (must be a positive integer)",
          "line 3: command: expected a number, got "10"",
          "line 4: command: invalid qty: 1.5 (must be a positive integer)",
          "line 5: command: unexpected field(s): newtotalqty",
        ],
        "ok": false,
      }
    `);
  });

  it("rejects an Amend with no change, bad values, Amend in v1, and unknown stp modes", () => {
    const r = parseLog(
      [
        '{"v":2,"seq":1,"ts":0,"command":{"type":"Amend","orderId":1}}',
        '{"v":2,"seq":2,"ts":0,"command":{"type":"Amend","orderId":1,"newQty":0}}',
        '{"v":2,"seq":3,"ts":0,"command":{"type":"Amend","orderId":1,"newPrice":"5"}}',
        '{"seq":4,"ts":0,"command":{"type":"Amend","orderId":1,"newQty":1}}',
        '{"v":2,"seq":5,"ts":0,"command":{"type":"NewMarket","orderId":5,"participant":"a","side":"Buy","qty":1,"stp":"Never"}}',
        '{"v":2,"seq":6,"ts":0,"command":{"type":"Cancel","orderId":5,"stp":"CancelBoth"}}',
        "",
      ].join("\n"),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchInlineSnapshot(`
      [
        "line 1: command: Amend needs newPrice or newTotalQty",
        "line 2: command: invalid qty: 0 (must be a positive integer)",
        "line 3: command: expected a number, got "5"",
        "line 4: command: unknown type "Amend"",
        "line 5: command: stp must be one of CancelResting, CancelAggressing, CancelBoth, DecrementAndCancel",
        "line 6: command: unexpected field(s): stp",
      ]
    `);
  });
});

describe("disabled traders in the log (D92)", () => {
  it("each command has a type of its own and says whom it is about; anything else is refused, and all of it in v1", () => {
    const cmds = [disable("alice"), enable("alice")];
    const lines = cmds.map((c, i) => encodeEvent({ seq: (i + 1) as never, ts: 0, command: c }));
    expect(lines.map((l) => l.replace(/,"crc":"\w+"/, ""))).toEqual(['{"v":3,"seq":1,"ts":0,"command":{"type":"Disable","participant":"alice"}}', '{"v":3,"seq":2,"ts":0,"command":{"type":"Enable","participant":"alice"}}']);
    const back = parseLog(`${lines.join("\n")}\n`);
    expect(back.ok && back.value.map((e) => e.command)).toEqual(cmds);
    const wrong = ['{"type":"Disable"}', '{"type":"Enable","everybody":true}', '{"type":"Disable","participant":"a","since":3}', '{"type":"Disable","participant":7}', '{"type":"disable","participant":"a"}'].map((c, i) => `{"v":2,"seq":${i + 1},"ts":0,"command":${c}}`);
    const r = parseLog(`${[...wrong, '{"seq":6,"ts":0,"command":{"type":"Disable","participant":"a"}}'].join("\n")}\n`);
    expect(r.ok ? [] : r.error).toEqual([
      "line 1: command: missing field(s): participant", "line 2: command: unexpected field(s): everybody", "line 3: command: unexpected field(s): since",
      "line 4: command: participant must be a string", 'line 5: command: unknown type "disable"', 'line 6: command: unknown type "Disable"',
    ]);
  });
});

describe("halts and mass cancels in the log (D88)", () => {
  it("each has a type of its own, and whose orders are cancelled is always in the record", () => {
    const cmds = [halt, resume, cancelAll("alice"), operatorCancels("alice"), cancelEverybody];
    const lines = cmds.map((c, i) => encodeEvent({ seq: (i + 1) as never, ts: 0, command: c }));
    expect(lines).toMatchInlineSnapshot(`
      [
        "{"v":3,"seq":1,"ts":0,"command":{"type":"Halt"},"crc":"d02ba86f"}",
        "{"v":3,"seq":2,"ts":0,"command":{"type":"Resume"},"crc":"5a758bce"}",
        "{"v":3,"seq":3,"ts":0,"command":{"type":"CancelAll","participant":"alice"},"crc":"2477a129"}",
        "{"v":3,"seq":4,"ts":0,"command":{"type":"OperatorCancel","participant":"alice"},"crc":"c0f20bae"}",
        "{"v":3,"seq":5,"ts":0,"command":{"type":"OperatorCancel","everybody":true},"crc":"2992ca10"}",
      ]
    `);
    const back = parseLog(`${lines.join("\n")}\n`);
    expect(back.ok && back.value.map((e) => e.command)).toEqual(cmds);
    const older = cmds.map((c, i) => encodeEventV2({ seq: (i + 1) as never, ts: 0, command: c })); // a v2 record has no checksum, and is still read
    expect(parseLog(`${older.join("\n")}\n`)).toMatchObject({ ok: true, value: cmds.map((command) => ({ command })) });
  });

  it("refuses everything that leaves open whose orders they are, and all of them in v1", () => {
    const commands = [
      '{"type":"CancelAll"}', '{"type":"CancelAll","everybody":true}', '{"type":"CancelAll","participant":""}', '{"type":"CancelAll","participant":null}', '{"type":"CancelAll","participant":"a","orderId":1}',
      '{"type":"OperatorCancel"}', '{"type":"OperatorCancel","everybody":"true"}', '{"type":"OperatorCancel","everybody":false}', '{"type":"OperatorCancel","participant":"a","everybody":true}', '{"type":"OperatorCancel","participant":["a"]}', '{"type":"OperatorCancel","side":"Buy"}',
      '{"type":"Halt","since":1}', '{"type":"Resume","participant":"a","why":"?"}', '{"type":"halt"}',
    ];
    const lines = commands.map((c, i) => `{"v":2,"seq":${i + 1},"ts":0,"command":${c}}`);
    const oldest = ['{"type":"Halt"}', '{"type":"Resume"}', '{"type":"CancelAll","participant":"a"}', '{"type":"OperatorCancel","everybody":true}'].map((c, i) => `{"seq":${lines.length + i + 1},"ts":0,"command":${c}}`);
    const r = parseLog(`${[...lines, ...oldest].join("\n")}\n`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchInlineSnapshot(`
      [
        "line 1: command: missing field(s): participant",
        "line 2: command: unexpected field(s): everybody",
        "line 3: command: invalid participant: "" (1-32 chars: letters, digits, space, _ . -; no space at the ends)",
        "line 4: command: participant must be a string",
        "line 5: command: unexpected field(s): orderId",
        "line 6: command: OperatorCancel needs a participant, or everybody: true",
        "line 7: command: everybody must be true when present",
        "line 8: command: everybody must be true when present",
        "line 9: command: unexpected field(s): participant",
        "line 10: command: participant must be a string",
        "line 11: command: OperatorCancel needs a participant, or everybody: true",
        "line 12: command: unexpected field(s): since",
        "line 13: command: unexpected field(s): participant, why",
        "line 14: command: unknown type "halt"",
        "line 15: command: unknown type "Halt"",
        "line 16: command: unknown type "Resume"",
        "line 17: command: unknown type "CancelAll"",
        "line 18: command: unknown type "OperatorCancel"",
      ]
    `);
  });
});

describe("PhaseChange in the log (D42)", () => {
  it("has exactly the fields that its phase needs", () => {
    const commands = ['"to":"Closed","seed":1', '"to":"AuctionInput"', '"to":"AuctionInput","referencePrice":100', '"to":"AuctionRandomClose","window":5,"seed":7,"a":1,"b":2', '"to":"Lunch"', '"at":"Closed"'];
    const r = parseLog(commands.map((c, i) => `{"v":2,"seq":${i + 1},"ts":0,"command":{"type":"PhaseChange",${c}}}\n`).join(""));
    if (r.ok) throw new Error("it was read");
    expect(r.error).toEqual([
      "line 1: command: unexpected field(s): seed",
      "line 2: command: missing field(s): referencePrice, bandPercent",
      "line 3: command: missing field(s): bandPercent",
      "line 4: command: unexpected field(s): a, b",
      "line 5: command: to must be one of PreOpen, Continuous, AuctionInput, AuctionNoCancel, AuctionRandomClose, Closed",
      "line 6: command: to must be one of PreOpen, Continuous, AuctionInput, AuctionNoCancel, AuctionRandomClose, Closed",
    ]);
  });
});

describe("ConfigSet in the log (D33)", () => {
  it("writes only the keys that are set, in a fixed order, and reads them back", () => {
    const cmds: EngineCommand[] = [
      { type: "ConfigSet", config: {} },
      { type: "ConfigSet", config: { maxAbsPosition: 9, collarTicks: 2, overrides: [{ participant: who("bob"), maxAbsPosition: 1 }] } },
    ];
    const lines = cmds.map((c, i) => encodeEventV2({ seq: (i + 1) as never, ts: 0, command: c }));
    expect(lines).toMatchInlineSnapshot(`
      [
        "{"v":2,"seq":1,"ts":0,"command":{"type":"ConfigSet","config":{}}}",
        "{"v":2,"seq":2,"ts":0,"command":{"type":"ConfigSet","config":{"collarTicks":2,"maxAbsPosition":9,"overrides":[{"participant":"bob","maxAbsPosition":1}]}}}",
      ]
    `);
    const back = parseLog(lines.join("\n"));
    expect(back.ok && back.value.map((e) => e.command)).toEqual([cmds[0], { type: "ConfigSet", config: { collarTicks: 2, maxAbsPosition: 9, overrides: [{ participant: "bob", maxAbsPosition: 1 }] } }]);
  });

  it("rejects bad configs with line numbers", () => {
    const r = parseLog(
      [
        '{"v":2,"seq":1,"ts":0,"command":{"type":"ConfigSet","config":{"collarTicks":0}}}',
        '{"v":2,"seq":2,"ts":0,"command":{"type":"ConfigSet","config":{"maxOrderQty":1.5}}}',
        '{"v":2,"seq":3,"ts":0,"command":{"type":"ConfigSet","config":{"overrides":[{"participant":"a"},{"participant":"a"}]}}}',
        '{"v":2,"seq":4,"ts":0,"command":{"type":"ConfigSet","config":{"limit":1}}}',
        '{"v":2,"seq":5,"ts":0,"command":{"type":"ConfigSet"}}',
        '{"seq":6,"ts":0,"command":{"type":"ConfigSet","config":{}}}',
        '{"v":2,"seq":7,"ts":0,"command":{"type":"ConfigSet","config":{},"x":1}}',
        '{"v":2,"seq":8,"ts":0,"command":{"type":"ConfigSet","config":{"overrides":[{"participant":"a","maxOrderQty":-1}]}}}',
        '{"v":2,"seq":9,"ts":0,"command":{"type":"ConfigSet","config":{"overrides":{}}}}',
        '{"v":2,"seq":10,"ts":0,"command":{"type":"ConfigSet","config":{"overrides":[5]}}}',
        '{"v":2,"seq":11,"ts":0,"command":{"type":"ConfigSet","config":{"overrides":[{"participant":"a","x":1,"y":2}]}}}',
        '{"v":2,"seq":12,"ts":0,"command":{"type":"ConfigSet","config":{"overrides":[{"participant":7}]}}}',
        '{"v":2,"seq":13,"ts":0,"command":{"type":"ConfigSet","config":{"overrides":[{"participant":" a"}]}}}',
        '{"v":2,"seq":14,"ts":0,"command":{"type":"ConfigSet","config":{"p":1,"q":2}}}',
        '{"v":2,"seq":15,"ts":0,"command":{"type":"ConfigSet","config":{},"x":1,"y":2}}',
        "",
      ].join("\n"),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchInlineSnapshot(`
      [
        "line 1: command: config: collarTicks must be a positive integer",
        "line 2: command: config: maxOrderQty must be a positive integer",
        "line 3: command: config: overrides[1]: participant a listed twice",
        "line 4: command: config: unexpected field(s): limit",
        "line 5: command: config: not an object",
        "line 6: command: unknown type "ConfigSet"",
        "line 7: command: unexpected field(s): x",
        "line 8: command: config: overrides[0]: maxOrderQty must be a positive integer",
        "line 9: command: config: overrides must be an array",
        "line 10: command: config: overrides[0] is not an object",
        "line 11: command: config: overrides[0]: unexpected field(s): x, y",
        "line 12: command: config: overrides[0]: participant must be a string",
        "line 13: command: config: overrides[0]: invalid participant: " a" (1-32 chars: letters, digits, space, _ . -; no space at the ends)",
        "line 14: command: config: unexpected field(s): p, q",
        "line 15: command: unexpected field(s): x, y",
      ]
    `);
  });
});

describe("the sender's own number in the log (D59)", () => {
  const event = (n: number, own?: string) => ({ seq: n as never, ts: 0, ...(own === undefined ? {} : { ref: must(ref(own)) }), command: cancel(n) });

  it("is written next to the command, only if there is one, and is read back", () => {
    const lines = [event(1, "k7Qz_-0"), event(2)].map(encodeEvent);
    expect(lines).toMatchInlineSnapshot(`
      [
        "{"v":3,"seq":1,"ts":0,"ref":"k7Qz_-0","command":{"type":"Cancel","orderId":1},"crc":"f8e50305"}",
        "{"v":3,"seq":2,"ts":0,"command":{"type":"Cancel","orderId":2},"crc":"79c28e26"}",
      ]
    `);
    const back = parseLog(lines.join("\n"));
    expect(back.ok && back.value).toEqual([event(1, "k7Qz_-0"), event(2)]);
    expect(back.ok && back.value.map((e) => "ref" in e)).toEqual([true, false]);
  });

  it("is refused if it is not a valid one, and in v1 and v2", () => {
    const withCrc = (body: string) => `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
    const v3 = (own: string) => withCrc(`{"v":3,"seq":1,"ts":0,"ref":${own},"command":{"type":"Cancel","orderId":1}}`);
    const problems = [
      ...['""', '"a b"', `"${"a".repeat(33)}"`, "7", "null"].map(v3),
      '{"v":2,"seq":1,"ts":0,"ref":"a","command":{"type":"Cancel","orderId":1}}',
      '{"seq":1,"ts":0,"ref":"a","command":{"type":"Cancel","orderId":1}}',
      withCrc('{"v":3,"seq":1,"ts":0,"command":{"type":"Cancel","orderId":1,"ref":"a"}}'),
    ].map((line) => parseEventLine(line));
    expect(problems.map((p) => (p.ok ? "read" : p.error))).toMatchInlineSnapshot(`
      [
        "invalid ref: "" (1-32 letters, digits, _ or -)",
        "invalid ref: "a b" (1-32 letters, digits, _ or -)",
        "invalid ref: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" (1-32 letters, digits, _ or -)",
        "invalid ref: 7 (1-32 letters, digits, _ or -)",
        "invalid ref: null (1-32 letters, digits, _ or -)",
        "unexpected field(s): ref",
        "unexpected field(s): ref",
        "command: unexpected field(s): ref",
      ]
    `);
  });

  it("does not change anything that a replay gives: every ref on every command, or none (property)", () => {
    const refs = fc.array(fc.option(fc.stringMatching(/^[A-Za-z0-9_-]{1,32}$/), { nil: undefined }), { minLength: 60, maxLength: 60 });
    fc.assert(
      fc.property(engineCommandsArb(60), refs, (cmds, own) => {
        const log = (which: (i: number) => string | undefined) => cmds.map((command, i) => encodeEvent({ ...event(i + 1, which(i)), command }) + "\n").join("");
        const [plain, numbered] = [log(() => undefined), log((i) => own[i])];
        const events = parseLog(numbered);
        if (!events.ok) throw new Error(events.error.join("\n"));
        expect(events.value.map((e) => e.ref)).toEqual(cmds.map((_, i) => own[i]));
        const [a, b] = [plain, numbered].map((text) => canonicalReplay(text, 1).replace(/"validBytes":\d+/, ""));
        expect(b).toBe(a);
      }),
      { numRuns: Number(process.env["PROP_RUNS"] ?? 100) },
    );
  });
});
