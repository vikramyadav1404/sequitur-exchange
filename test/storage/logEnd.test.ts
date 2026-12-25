// What a crash can leave behind the last good record, and what it can't (D63).

import { describe, expect, it } from "vitest";
import { encodeEvent, encodeEventV2, scanLog } from "../../src/log/eventLog.js";
import { textFile } from "../../src/storage/fs.js";
import { canBeUnfinished, goodRecords, isUnfinishedWrite, LONGEST_RECORD } from "../../src/storage/logEnd.js";
import type { EngineCommand, OrderId, ParticipantId, Price, Qty, Ref, SeqNo } from "../../src/domain/types.js";
import { buy, cancel, cancelAll, cancelEverybody, halt, sell } from "../support/builders.js";

const record = (seq: number, command: EngineCommand = buy(seq, 100, 1)): string => `${encodeEvent({ seq: seq as SeqNo, ts: 0, command })}\n`;
const zeros = (n: number): string => "\0".repeat(n);
/** One bit of one character, also of the eighth, which makes it a byte that is no ASCII. */
const flip = (text: string, at: number, bit: number): string => text.slice(0, at) + String.fromCharCode(text.charCodeAt(at) ^ (1 << bit)) + text.slice(at + 1);

const MAX = Number.MAX_SAFE_INTEGER;
const longest = encodeEvent({
  seq: MAX as SeqNo,
  ts: -MAX,
  ref: "r".repeat(32) as Ref,
  command: { type: "NewLimit", orderId: MAX as OrderId, participant: "p".repeat(32) as ParticipantId, side: "Sell", price: MAX as Price, qty: MAX as Qty, postOnly: true, stp: "DecrementAndCancel" },
});
const bigConfig = (traders: number) =>
  record(1, { type: "ConfigSet", config: { overrides: Array.from({ length: traders }, (_, i) => ({ participant: `P${i}` as ParticipantId, maxOrderQty: 5 })) } });

describe("a write that a crash has cut short", () => {
  it("can end at any character of a record; the longest record is known", () => {
    for (const r of [record(1), `${longest}\n`, bigConfig(1), bigConfig(100), record(1, halt), record(1, cancelAll("p".repeat(32))), record(1, cancelEverybody)]) {
      for (let n = 1; n < r.length; n++) expect(isUnfinishedWrite(r.slice(0, n), 0), `${n} of ${r.length}`).toBe(true);
    }
    expect(longest.length + 1).toBe(LONGEST_RECORD); // with a larger limit more than one record could be gone
    expect(bigConfig(100).length).toBeGreaterThan(LONGEST_RECORD);
  });

  it("can read as zeros where a whole sector is missing: all of it, its end or its beginning", () => {
    const r = record(1);
    expect(isUnfinishedWrite(zeros(r.length), 0)).toBe(true); // the file has its new length, but not its new content
    for (const n of [1, 40, r.length - 1]) {
      const at = 512 * 3 - n; // the first n characters are in one sector, the others in the next one
      expect(isUnfinishedWrite(r.slice(0, n) + zeros(r.length - n), at), `the end after ${n}`).toBe(true);
      expect(isUnfinishedWrite(zeros(n) + r.slice(n), at), `the first ${n}`).toBe(true);
    }
  });

  it("does not have zeros in a part of a sector", () => {
    const r = record(1);
    for (let n = 1; n < r.length; n++) {
      const place = `${n} of ${r.length}`;
      expect(isUnfinishedWrite(r.slice(0, n) + zeros(r.length - n), 0), place).toBe(false);
      expect(isUnfinishedWrite(zeros(n) + r.slice(n), 0), place).toBe(false);
    }
    expect(isUnfinishedWrite(zeros(41) + r.slice(41), 512 - 40)).toBe(false); // one sector, and one character of the next one
    expect(isUnfinishedWrite(r.slice(0, 41) + zeros(r.length - 41), 512 - 40)).toBe(false);
  });

  it("has them exactly from one sector to the next, wherever the record begins", () => {
    const r = `${longest}\n`;
    for (const at of [0, 1, 190, 255, 256, 257, 300, 452, 511, 512, 5_000]) {
      for (let n = 1; n < r.length; n++) {
        const edge = (at + n) % 512 === 0;
        expect(isUnfinishedWrite(r.slice(0, n) + zeros(r.length - n), at), `the end after ${n}, from ${at}`).toBe(edge);
        expect(isUnfinishedWrite(zeros(n) + r.slice(n), at), `the first ${n}, from ${at}`).toBe(edge);
      }
    }
  });
});

describe("what no crash leaves behind", () => {
  it("one flipped bit anywhere in the last record, also in its newline, wherever the record is in the file", () => {
    const r = record(7);
    for (const start of [0, 512 - 1, 512 - 60, 512 - r.length + 1]) {
      for (let at = 0; at < r.length; at++) for (let bit = 0; bit < 8; bit++) expect(isUnfinishedWrite(flip(r, at, bit), start), `bit ${bit} of character ${at}`).toBe(false);
    }
  });

  it("a damaged newline, whatever comes after it; without the newline, or with zeros, the write was not finished", () => {
    const whole = record(7).slice(0, -1);
    const at = 512 - whole.length; // the newline is in a sector of its own
    expect(isUnfinishedWrite(whole, 0)).toBe(true);
    expect(isUnfinishedWrite(whole + zeros(1), at)).toBe(true);
    expect(isUnfinishedWrite(whole + zeros(1), 0)).toBe(false);
    expect(isUnfinishedWrite(`${whole}\v`, 0)).toBe(false);
    expect(isUnfinishedWrite(`${whole}\v${record(8).slice(0, 30)}`, 0)).toBe(false);
    expect(isUnfinishedWrite(`${whole}\v${zeros(40)}`, at - 1)).toBe(false); // and then a write that did not get to the disk
    expect(isUnfinishedWrite(`${whole.replace('"qty":1', '"qty":2')}\v`, 0)).toBe(true); // two damaged places look like a part of a write
  });

  it("a damaged record and then a write of which nothing got to the disk: the record was complete before that write began", () => {
    const damaged = flip(record(7), 60, 0);
    const at = 512 - damaged.length; // so the zeros are in a sector of their own
    for (const n of [1, 40, LONGEST_RECORD - damaged.length]) expect(isUnfinishedWrite(damaged + zeros(n), at), `${n} zeros`).toBe(false);
    expect(isUnfinishedWrite(zeros(40), 512)).toBe(true); // that write alone
  });

  it("more than one line, more than one record can have, or zeros over many records", () => {
    const [a, b] = [record(7), record(8)];
    for (const rest of [
      a.slice(0, 50) + a.slice(60) + b.slice(0, 20), // damaged, and then a write that was cut short
      `${a.slice(0, 50)}\n`,
      "\n",
      b, // a good record with the wrong number is whole, too
      zeros(LONGEST_RECORD + 1),
      a.slice(0, 80) + zeros(4096),
      "x".repeat(LONGEST_RECORD + 1),
      bigConfig(100).slice(0, 1024) + zeros(900),
    ]) expect(isUnfinishedWrite(rest, 0), JSON.stringify(rest.slice(0, 60))).toBe(false);
    expect(isUnfinishedWrite(zeros(LONGEST_RECORD), 0)).toBe(true); // the limit itself
  });
});

describe("canBeUnfinished", () => {
  it("says the same as isUnfinishedWrite about the end of a file, but reads only the beginning of a long one", () => {
    const before = record(1);
    const ends = [
      record(2).slice(0, -1), record(2), zeros(40), zeros(LONGEST_RECORD), zeros(4 * LONGEST_RECORD), zeros(4 * LONGEST_RECORD + 1), zeros(5_000), "x".repeat(LONGEST_RECORD), "x".repeat(5_000),
      longest.slice(0, 300), bigConfig(100).slice(0, 1_500), bigConfig(100), bigConfig(100).slice(0, 1_024) + zeros(900), `${bigConfig(100).slice(0, 1_500)}\n${record(3)}`, "\u20ac".repeat(LONGEST_RECORD), "",
    ];
    for (const end of ends) {
      const file = textFile(before + end);
      let most = 0;
      const seen = canBeUnfinished({ size: file.size, read: (from, to) => ((most = Math.max(most, Math.min(to, file.size) - from)), file.read(from, to)) }, before.length);
      expect(seen, JSON.stringify(end.slice(0, 60))).toBe(isUnfinishedWrite(end, before.length));
      if (!end.includes("ConfigSet")) expect(most).toBeLessThanOrEqual(4 * LONGEST_RECORD);
    }
  });
});

describe("goodRecords", () => {
  it("counts what can still be read, and says which numbers it has", () => {
    const text = `${record(3)}#${record(4)}${encodeEventV2({ seq: 5 as SeqNo, ts: 0, command: cancel(1) })}\n${record(6, sell(6, 101, 1))}${record(7).slice(0, -1)}`;
    expect(goodRecords(text)).toEqual({ count: 3, first: 3, last: 6 }); // the last one has no newline
    for (const nothing of ["", "junk\n", record(1).slice(0, -1)]) expect(goodRecords(nothing)).toBeUndefined();
    expect(scanLog(record(1)).stop).toBeUndefined();
  });
});
