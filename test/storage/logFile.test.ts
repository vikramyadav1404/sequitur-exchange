// Reading a log piece by piece (D66) has to give the same as reading it at once, wherever the pieces end.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { crc32, crcOfBytes } from "../../src/log/crc32.js";
import { encodeEvent, encodeEventV2, parseLog, scanLog } from "../../src/log/eventLog.js";
import { randomCommands, randomLog } from "../../src/sim/logText.js";
import { MemoryFileSystem, textFile, type OpenFile } from "../../src/storage/fs.js";
import { checksum, eachLine, isText, PIECE, readEvents, sameBytes, scanFile } from "../../src/storage/logFile.js";
import type { SeqNo, SequencedEvent } from "../../src/domain/types.js";
import { buy } from "../support/builders.js";

const bytesFile = (bytes: Uint8Array): OpenFile => ({ size: bytes.length, read: (from, to) => bytes.subarray(from, to) });
const line = (seq: number): string => encodeEvent({ seq: seq as SeqNo, ts: 0, command: buy(seq, 100, 1) });

function linesOf(file: OpenFile, piece?: number, longest?: number): { lines: (string | undefined)[]; rest: boolean } {
  const lines: (string | undefined)[] = [];
  const rest = eachLine(file, 0, (l) => lines.push(l) > 0, piece, longest);
  return { lines, rest };
}

describe("scanFile", () => {
  it("finds the same events, the same end and the same reason as scanLog, in good logs and in damaged ones", () => {
    let damaged = 0;
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), fc.integer({ min: 1, max: 60 }), fc.integer({ min: 1, max: 700 }), (seed, n, piece) => {
        const text = randomLog(seed, randomCommands(seed, n));
        const events: SequencedEvent[] = [];
        const lines: string[] = [];
        const scan = scanFile(textFile(text), (event, l) => void (events.push(event), lines.push(l)), piece);
        const read = scanLog(text);
        let want = read;
        // A line with a control character is given up at the end of a piece. It was no record anyway, only the reason has other words.
        const givenUp = scan.stop === `record ${scan.count + 1}: not a record, and too long to be read`;
        if (givenUp) {
          const bad = text.slice(want.validLength).split("\n")[0] as string;
          expect([bad.length >= piece, /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(bad), want.stop?.startsWith(`record ${scan.count + 1}: `)]).toEqual([true, true, true]);
          want = { ...read, stop: scan.stop };
        }
        expect({ events, validLength: scan.validLength, stop: scan.stop, unknownRecord: scan.unknownRecord }).toEqual(want);
        expect([scan.count, lines.map((l) => `${l}\n`).join("")]).toEqual([want.events.length, text.slice(0, want.validLength)]);
        if (want.stop !== undefined) damaged++;
      }),
      { numRuns: 300 },
    );
    expect(damaged).toBeGreaterThan(50);
  });

  it("stops at a line that can't be a text, and says which one it is", () => {
    const text = `${line(1)}\n${"\0".repeat(3_000)}\n${line(3)}\n`;
    const seqs: number[] = [];
    const scan = scanFile(textFile(text), (e) => seqs.push(e.seq), 1_000);
    expect([seqs, scan.stop, scan.unknownRecord]).toEqual([[1], "record 2: not a record, and too long to be read", false]);
  });
});

describe("eachLine", () => {
  it("cuts any bytes into the same lines as somebody who has all of them, also bytes that are no text", () => {
    // Many newlines, pieces of characters with more than one byte, and the mark that some editors put at the start of a file.
    const byte = fc.oneof(fc.constant(0x0a), fc.constantFrom(0xef, 0xbb, 0xbf, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f), fc.integer({ min: 0x20, max: 0xff }));
    fc.assert(
      fc.property(fc.array(byte, { maxLength: 120 }), fc.integer({ min: 1, max: 40 }), (list, piece) => {
        const bytes = Uint8Array.from(list);
        const all = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes).split("\n");
        const { lines, rest } = linesOf(bytesFile(bytes), piece);
        expect([lines, rest]).toEqual([all.slice(0, -1), all.at(-1) !== ""]);
      }),
      { numRuns: 2_000 },
    );
  });

  it("a line may be longer than a piece, up to the longest text there can be", () => {
    const text = `a\n${"b".repeat(100)}\nc\n`;
    for (const piece of [1, 7, 64, 99, 100, 101]) expect(linesOf(textFile(text), piece, 101).lines).toEqual(["a", "b".repeat(100), "c"]);
    expect(linesOf(textFile(text), 7, 50).lines).toEqual(["a", undefined, "c"]);
  });

  it("gives a long line up as soon as it has a control character that no record has; a tab or a line end of Windows is none", () => {
    const asked = (text: string): number => {
      let most = 0;
      const file = textFile(text);
      eachLine({ size: file.size, read: (from, to) => ((most = Math.max(most, to - from)), file.read(from, to)) }, 0, () => true, 10);
      return most;
    };
    expect(asked(`${"a".repeat(5)}\0${"b".repeat(500)}\n`)).toBe(10);
    expect(linesOf(textFile(`aaaa\r\t${"b".repeat(500)}\r\n`), 5).lines).toEqual([`aaaa\r\t${"b".repeat(500)}\r`]);
    expect(asked("b".repeat(65))).toBe(80); // 10, 20, 40, 80: it is not all asked for at once
  });

  it("does not hold a long line of zeros in memory, and finds what comes after it", () => {
    const size = 50 * PIECE;
    const end = new TextEncoder().encode(`\n${line(9)}\n`);
    let most = 0;
    const file: OpenFile = {
      size: size + end.length,
      read: (from, to) => {
        most = Math.max(most, to - from);
        const bytes = new Uint8Array(Math.min(to, size + end.length) - from);
        for (let i = Math.max(from, size); i < Math.min(to, size + end.length); i++) bytes[i - from] = end[i - size] as number;
        return bytes;
      },
    };
    expect(linesOf(file)).toEqual({ lines: [undefined, line(9)], rest: false });
    expect(most).toBe(PIECE);
    expect(linesOf({ ...file, size })).toEqual({ lines: [], rest: true });
  });

  it("begins where it is told, also behind the 4 gigabytes that a number of 32 bits can count, and ends when it is told", () => {
    const start = 2 ** 32 + 5;
    const text = new TextEncoder().encode("one\ntwo\nthree\n");
    const file: OpenFile = { size: start + text.length, read: (from, to) => text.subarray(from - start, to - start) };
    const seen: (string | undefined)[] = [];
    expect(eachLine(file, start, (l) => seen.push(l) < 2, 6)).toBe(false);
    expect(seen).toEqual(["one", "two"]);
  });

  it("a file that becomes shorter meanwhile is an error, and no endless loop", () => {
    const file: OpenFile = { size: 10, read: (from) => new Uint8Array(from === 0 ? [0x61, 0x0a] : []) };
    expect(() => linesOf(file)).toThrow("the file has become shorter while it was read");
  });
});

describe("comparing files", () => {
  it("sameBytes, isText and checksum look at every byte, also behind the first piece", () => {
    const long = new Uint8Array(PIECE + 10).fill(0x61);
    const other = long.slice();
    const file = bytesFile(long);
    expect(sameBytes(file, 0, bytesFile(other))).toBe(true);
    expect(sameBytes(file, 3, bytesFile(other.slice(3)))).toBe(true);
    expect(sameBytes(file, 0, bytesFile(other.slice(1)))).toBe(false);
    expect([isText(file), checksum(file, 0)]).toEqual([true, crcOfBytes(long)]);
    other[PIECE + 9] = 0xff;
    expect(sameBytes(file, 0, bytesFile(other))).toBe(false);
    expect(isText(bytesFile(other))).toBe(false);
    expect(checksum(bytesFile(other), 0)).not.toBe(checksum(file, 0));
    expect(checksum(file, PIECE)).toBe(crcOfBytes(long.slice(PIECE)));
  });

  it("the checksum of bytes is the one of the text, in one piece or in several", () => {
    const bytes = new TextEncoder().encode("123456789 \u20ac");
    const hex = (crc: number) => crc.toString(16).padStart(8, "0");
    expect(hex(crcOfBytes(bytes))).toBe(crc32("123456789 \u20ac"));
    expect(hex(crcOfBytes(bytes.slice(4), crcOfBytes(bytes.slice(0, 4))))).toBe(crc32("123456789 \u20ac"));
    expect(crcOfBytes(new Uint8Array())).toBe(0);
  });
});

describe("readEvents", () => {
  const read = (text: string, stopAt = Infinity) => {
    const fs = new MemoryFileSystem();
    fs.create("log");
    fs.append("log", text);
    const events: SequencedEvent[] = [];
    const r = readEvents("log", (event) => events.push(event) < stopAt, fs);
    return { r, events };
  };

  it("says the same as readLog about good and bad logs, with the same line numbers, but gives one event at a time", () => {
    const by = (rand: number) => ["", "\n", "\n\n", " \n", "\t", "x", "\nx\n", line(1), `${line(1)}\r\n`][rand] as string;
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), fc.integer({ min: 1, max: 30 }), fc.integer({ min: 0, max: 8 }), fc.boolean(), (seed, n, more, cut) => {
        const log = randomLog(seed, randomCommands(seed, n)) + by(more);
        const text = cut ? log.slice(0, -1) : log;
        const want = parseLog(text);
        const { r, events } = read(text);
        expect(r).toEqual(want.ok ? { ok: true, value: undefined } : want);
        if (want.ok) expect(events).toEqual(want.value);
      }),
      { numRuns: 500 },
    );
  });

  it("does the same with a log of several pieces, with and without a newline at its end, also where that ends a piece", () => {
    const text = Array.from({ length: 9_000 }, (_, i) => `${line(i + 1)}\n`).join("");
    expect(text.length).toBeGreaterThan(PIECE);
    const filler = text.slice(0, text.lastIndexOf("\n", PIECE - 400) + 1);
    const old = encodeEventV2({ seq: 1 as SeqNo, ts: 0, command: buy(1, 100, 1) }); // it has no checksum, so there may be spaces in it
    const padded = (size: number) => `${filler}{${" ".repeat(size - filler.length - old.length)}${old.slice(1)}`;
    for (const t of [text, text.slice(0, -1), ...[PIECE - 1, PIECE, PIECE + 1].flatMap((n) => [padded(n), `${padded(n)}\n`])]) {
      const want = parseLog(t);
      const { r, events } = read(t);
      expect([r.ok, events.length]).toEqual([true, want.ok ? want.value.length : 0]);
      expect(events.at(-1)).toEqual(want.ok ? want.value.at(-1) : undefined);
    }
    const { r, events } = read(`${line(1)}\n${"\0".repeat(2 * PIECE)}\n${line(2)}\n\nx`);
    expect(r).toEqual({ ok: false, error: ["line 2: not a record, and too long to be read", "line 4: empty line", "line 5: not valid JSON"] });
    expect(events).toHaveLength(1); // none after the first problem
  });

  it("stops when it is told, names a missing file, and does not list problems without end", () => {
    expect(read(`${line(1)}\n${line(2)}\n${line(3)}\n`, 2).events).toHaveLength(2);
    expect(readEvents("nothing", () => true, new MemoryFileSystem())).toEqual({ ok: false, error: ["no such file: nothing"] });
    const { r } = read("x\n".repeat(150));
    expect(!r.ok && [r.error.length, r.error[0], r.error[99], r.error[100]]).toEqual([101, "line 1: not valid JSON", "line 100: not valid JSON", "... and 50 more"]);
    expect(read("").r.ok).toBe(true);
  });
});
