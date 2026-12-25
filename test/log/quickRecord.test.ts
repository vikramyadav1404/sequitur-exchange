// The short way through a log (D78) may only leave records to `parseEventLine`. It may never read one that `parseEventLine` refuses, or
// read it in another way.

import fc from "fast-check";
import { crc32 as zlibCrc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { SequencedEvent } from "../../src/domain/types.js";
import { crc32, crcOfBytes, crcOfText, crcOfTwo, hexOf } from "../../src/log/crc32.js";
import { afterRecord, encodeEvent, encodeEventV2, parseEventLine } from "../../src/log/eventLog.js";
import { QuickRecord } from "../../src/log/quickRecord.js";
import { longStream } from "../../src/bench/longLog.js";
import { Rand } from "../../src/sim/rand.js";

const bytesOf = (text: string) => new TextEncoder().encode(text);
const quick = new QuickRecord();
/** What the short way reads in a line: the event, or undefined if it leaves it. */
function read(line: string, before = "", behind = ""): SequencedEvent | undefined {
  const bytes = bytesOf(`${before}${line}\n${behind}`);
  const from = bytesOf(before).length;
  const next = quick.read(bytes, from, bytes.length);
  if (next === 0) return undefined;
  expect(next).toBe(from + line.length + 1);
  return quick.event(bytes);
}
const withCrc = (body: string): string => `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
const order = { orderId: 7, participant: "P1", side: "Buy", price: 100, qty: 5 };
const event = (command: object, more: object = {}): SequencedEvent => ({ seq: 3, ts: 1000, ...more, command }) as unknown as SequencedEvent;

describe("the short way", () => {
  it("reads every usual record, wherever it is, with every field", () => {
    const { orderId, participant, side, price: _price, qty } = order;
    for (const command of [
      { type: "NewLimit", ...order }, { type: "NewIOC", ...order }, { type: "NewFOK", ...order, side: "Sell" }, { type: "NewMarket", orderId, participant, side, qty },
      { type: "NewLimit", ...order, participant: "a b.c_d-e", price: 999_999_999_999_999, qty: 1 }, { type: "NewLimit", ...order, participant: "x".repeat(32) },
      { type: "Cancel", orderId }, { type: "Amend", orderId, newPrice: 5 }, { type: "Amend", orderId, newQty: 6 }, { type: "Amend", orderId, newPrice: 5, newQty: 6 },
      { type: "Amend", orderId, newTotalQty: 6 }, { type: "Amend", orderId, newPrice: 5, newTotalQty: 6 },
    ]) {
      for (const more of [{}, { ref: "k7Qz_-" }, { ref: "r".repeat(32) }, { ts: 0 }, { seq: 999_999_999_999_999 }]) {
        const line = encodeEvent(event(command, more));
        for (const [before, behind] of [["", ""], ["xx\n", line], ["{", "\n"]]) expect(read(line, before, behind), line).toEqual(event(command, more));
        expect(quick.crc).toBe(parseInt(line.slice(-10, -2), 16));
      }
    }
  });

  it("leaves everything else, also what is right", () => {
    const big = 9_007_199_254_740_991;
    const left = [
      encodeEvent(event({ type: "NewLimit", ...order, postOnly: true })), encodeEvent(event({ type: "NewLimit", ...order, stp: "CancelBoth" })), encodeEvent(event({ type: "NewLimit", ...order, price: big })),
      encodeEvent(event({ type: "ConfigSet", config: {} })), encodeEvent(event({ type: "PhaseChange", to: "Closed" })), encodeEvent(event({ type: "Cancel", orderId: 1 }, { ts: -5 })),
      encodeEventV2(event({ type: "Cancel", orderId: 1 })), withCrc('{"v":3,"seq":3,"ts":1000,"command":{"orderId":1,"type":"Cancel"}}'), withCrc('{"v":3, "seq":3,"ts":1000,"command":{"type":"Cancel","orderId":1}}'),
    ];
    for (const line of left) expect([parseEventLine(line).ok, read(line)], line).toEqual([true, undefined]);
    const wrong = [
      '{"v":3,"seq":0,"ts":1,"command":{"type":"Cancel","orderId":1}}', '{"v":3,"seq":03,"ts":1,"command":{"type":"Cancel","orderId":1}}', '{"v":3,"seq":3,"ts":01,"command":{"type":"Cancel","orderId":1}}',
      '{"v":3,"seq":3,"ts":1,"command":{"type":"Cancel","orderId":0}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"Cancel"}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"Amend","orderId":1}}',
      '{"v":3,"seq":3,"ts":1,"command":{"type":"Amend","orderId":1,"newQty":0}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"Amend","orderId":1,"newPrice":0,"newQty":5}}', '{"v":3,"seq":,"ts":1,"command":{"type":"Cancel","orderId":1}}',
      '{"v":3,"seq":3,"ts":,"command":{"type":"Cancel","orderId":1}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"","orderId":1}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"","orderId":1,"participant":"a","side":"Buy","price":1,"qty":1}}',
      '{"v":3,"seq":3,"ts":1,"command":{"type":"","orderId":1,"participant":"a","side":"Buy","qty":1}}',
      '{"v":3,"seq":3,"ts":1,"ref":"","command":{"type":"Cancel","orderId":1}}', `{"v":3,"seq":3,"ts":1,"ref":"${"a".repeat(33)}","command":{"type":"Cancel","orderId":1}}`, '{"v":3,"seq":3,"ts":1,"ref":"a b","command":{"type":"Cancel","orderId":1}}',
      '{"v":3,"seq":3,"ts":1,"command":{"type":"NewLimit","orderId":1,"participant":" a","side":"Buy","price":1,"qty":1}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"NewLimit","orderId":1,"participant":"a ","side":"Buy","price":1,"qty":1}}',
      '{"v":3,"seq":3,"ts":1,"command":{"type":"NewLimit","orderId":1,"participant":"","side":"Buy","price":1,"qty":1}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"NewLimit","orderId":1,"participant":"a","side":"Hold","price":1,"qty":1}}',
      '{"v":3,"seq":3,"ts":1,"command":{"type":"NewMarket","orderId":1,"participant":"a","side":"Buy","price":1,"qty":1}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"NewIOC","orderId":1,"participant":"a","side":"Buy","qty":1}}',
      '{"v":3,"seq":3,"ts":1,"command":{"type":"Amend","orderId":1,"newTotalQty":0}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"Amend","orderId":1,"newTotalQty":5,"newQty":5}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"Amend","orderId":1,"newPrice":5,"newQty":5,"newTotalQty":5}}',
      '{"v":3,"seq":3,"ts":1,"command":{"type":"NewLimits","orderId":1,"participant":"a","side":"Buy","price":1,"qty":1}}', '{"v":4,"seq":3,"ts":1,"command":{"type":"Cancel","orderId":1}}', '{"v":3,"seq":3,"ts":1,"command":{"type":"Cancel","orderId":1},"x":1}',
    ];
    for (const body of wrong) expect([parseEventLine(withCrc(body)).ok, read(withCrc(body))], body).toEqual([false, undefined]);
  });

  it("keeps names, but never gives one for another that has the same place", () => {
    const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"];
    const lineOf = (participant: string) => encodeEvent(event({ type: "NewLimit", ...order, participant }));
    const nameIn = (participant: string) => (read(lineOf(participant)) as { command: { participant: string } }).command.participant;
    // There are 1024 places, and many more names of two letters: each one after every other of a few, so that all kinds of them meet.
    const names = letters.flatMap((a) => letters.map((b) => a + b));
    for (let round = 0; round < 2; round++) for (const name of names) expect(nameIn(name)).toBe(name);
    // The same with others in the same place on purpose: longer, shorter, and with the same first letters.
    for (const name of ["a", "ab", "abc", "abd", "xbc", "a".repeat(31), "a".repeat(32), "a".repeat(30) + "b", "ab", "a"]) expect(nameIn(name)).toBe(name);
  });

  it("needs the newline and every byte before it", () => {
    const line = encodeEvent(event({ type: "NewLimit", ...order }, { ref: "r1" }));
    const bytes = bytesOf(`${line}\n`);
    for (let end = 0; end < bytes.length; end++) {
      expect(quick.read(bytes.subarray(0, end), 0, end)).toBe(0);
      expect(quick.read(bytes, 0, end)).toBe(0); // the bytes behind the end are from an earlier piece
    }
    expect(quick.read(bytes, 0, bytes.length)).toBe(bytes.length);
  });

  it("reads a record as `parseEventLine` does, or leaves it: every flipped bit, and random changes with a new checksum (fixed seeds)", () => {
    const next = longStream({ seed: 5 });
    const rand = new Rand(78);
    const parts = ['"', ",", "}", "0", "1", " ", "\\u0031", '"ref":"x",', '"qty":2', "Buy", "NewIOC", "-", ".", "1e3", "\u00e4", "\0", "9007199254740993"];
    let same = 0;
    for (let seq = 1; seq <= 4_000; seq++) {
      const line = encodeEvent({ seq, ts: seq * 7, command: next(), ...(seq % 3 === 0 ? { ref: `r${seq}` } : {}) } as SequencedEvent);
      expect(read(line)).toEqual((parseEventLine(line) as { value: SequencedEvent }).value);
      const body = `${line.slice(0, line.lastIndexOf(',"crc"'))}}`;
      const at = rand.int(0, body.length - 1);
      const changed = withCrc(body.slice(0, at) + rand.pick(parts) + body.slice(at + rand.int(0, 4)));
      const flipped = bytesOf(line);
      flipped[rand.int(0, flipped.length - 1)] = (flipped[rand.int(0, flipped.length - 1)] as number) ^ (1 << rand.int(0, 6));
      for (const text of [changed, new TextDecoder().decode(flipped)]) {
        if (text.includes("\n")) continue;
        const got = read(text);
        const want = parseEventLine(text);
        if (got !== undefined) {
          expect(want, text).toEqual({ ok: true, value: got });
          same++;
        }
      }
    }
    expect(same).toBeGreaterThan(100); // for example another price
  });
});

describe("the checksum", () => {
  it("is the one of zlib, however the bytes are cut (property)", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 70 }), fc.nat(70), fc.nat(70), (bytes, a, b) => {
        const [from, to] = [Math.min(a, bytes.length), Math.min(Math.max(a, b), bytes.length)];
        expect(crcOfBytes(bytes, 0, from, to)).toBe(zlibCrc32(bytes.subarray(from, to)));
        expect(crcOfBytes(bytes.subarray(from), crcOfBytes(bytes.subarray(0, from)))).toBe(zlibCrc32(bytes));
      }),
      { numRuns: 500 },
    );
  });

  it("of two checksums, and the one over all records, is the same as of their texts", () => {
    fc.assert(
      fc.property(fc.nat({ max: 0xffffffff }), fc.nat({ max: 0xffffffff }), (a, b) => {
        expect(crcOfTwo(a, b)).toBe(crcOfText(hexOf(a) + hexOf(b)));
      }),
    );
    const line = encodeEvent(event({ type: "Cancel", orderId: 1 }));
    expect(afterRecord({ length: 10, sum: "0000abcd" }, line)).toEqual({ length: 11 + line.length, sum: hexOf(crcOfTwo(0xabcd, parseInt(line.slice(-10, -2), 16))) });
  });
});
