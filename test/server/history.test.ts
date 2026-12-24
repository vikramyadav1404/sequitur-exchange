// The records for everybody who asks: the newest ones from memory, the others from the file (D67).

import { describe, expect, it } from "vitest";
import { encodeEvent, encodeEventV2 } from "../../src/log/eventLog.js";
import { DamagedHistoryError, History, RECENT } from "../../src/server/history.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import type { SeqNo, SequencedEvent } from "../../src/domain/types.js";
import { Rand } from "../../src/sim/rand.js";
import { buy } from "../support/builders.js";

/** The lines with other ones in place of `count` from number `at` on. */
const put = (lines: string[], at: number, by: string[], count = by.length): string[] => [...lines.slice(0, at), ...by, ...lines.slice(at + count)];
const LOG = "d/log.ndjson";
const event = (seq: number): SequencedEvent => ({ seq: seq as SeqNo, ts: seq, command: buy(seq, 100, 1) });
/** An old market: its first records have no checksum, the next ones are of version 2, the others of version 3. */
const lineOf = (seq: number): string => (seq <= 3_000 ? encodeEventV2(event(seq)) : encodeEvent(event(seq)));

function history(n: number): { fs: MemoryFileSystem; h: History } {
  const fs = new MemoryFileSystem();
  const h = new History(fs, LOG);
  fs.create(LOG);
  const lines = Array.from({ length: n }, (_, i) => lineOf(i + 1));
  fs.append(LOG, lines.map((l) => `${l}\n`).join(""));
  for (const line of lines) h.add(line);
  return { fs, h };
}

describe("History", () => {
  it("gives any records as lines of version 3, wherever they are and whoever has written them", () => {
    const n = 2 * RECENT + 1_500;
    const { h } = history(n);
    const want = Array.from({ length: n }, (_, i) => encodeEvent(event(i + 1)));
    expect(h.last()).toBe(n);
    const rand = new Rand(3);
    const inFile = n - (RECENT + 1_500);
    const places = [1, 2, 255, 256, 257, 512, 513, 3_000, 3_001, inFile, inFile + 1, inFile + 2, n - 1, n, n + 1, ...Array.from({ length: 200 }, () => rand.int(1, n))];
    for (const first of places) for (const size of [1, 255, 256, 257, 2_000]) expect(h.lines(first, size)).toEqual(want.slice(first - 1, first - 1 + size));
  });

  it("holds between RECENT and twice as many of them in memory", () => {
    for (const [n, oldest] of [[10 * RECENT, 9 * RECENT + 1], [11 * RECENT - 1, 9 * RECENT + 1], [11 * RECENT, 10 * RECENT + 1]] as const) {
      const { fs, h } = history(n);
      fs.create(LOG); // the file is empty now, so what can still be had is what is in memory
      expect(h.lines(oldest, n).length).toBe(n - oldest + 1);
      expect(() => h.lines(oldest - 1, 1)).toThrow(DamagedHistoryError);
    }
  });

  it("reads no more of the file than the blocks that it needs", () => {
    const { fs, h } = history(3 * RECENT);
    const reading = fs.reading.bind(fs);
    let bytes = 0;
    fs.reading = (path, work) => reading(path, (file) => work({ size: file.size, read: (from, to) => ((bytes += to - from), file.read(from, to)) }));
    const most = 256 * (lineOf(3 * RECENT).length + 1);
    for (const [first, n, blocks] of [[1, 1, 1], [256, 1, 1], [257, 256, 1], [256, 2, 2], [1, 512, 2]] as const) {
      bytes = 0;
      h.lines(first, n);
      expect(bytes).toBeLessThanOrEqual(blocks * most);
    }
    bytes = 0;
    h.lines(3 * RECENT - 10, 5);
    h.lines(3 * RECENT + 1, 5);
    expect(bytes).toBe(0);
  });

  it("never gives a record that is not the one that was asked for", () => {
    const n = 2 * RECENT + 100;
    const damage: [string, (lines: string[]) => string[]][] = [
      ["a flipped bit", (l) => put(l, 3_999, [(l[3_999] as string).replace('"qty":1', '"qty":3')])],
      ["a record is missing", (l) => put(l, 3_999, [], 1)],
      ["two have changed places", (l) => put(l, 3_999, l.slice(3_999, 4_001).reverse())],
      ["the end is missing", (l) => l.slice(0, 3_999)],
      ["other text", (l) => put(l, 3_999, ["\0".repeat((l[3_999] as string).length)])],
    ];
    for (const [what, change] of damage) {
      const { fs, h } = history(n);
      const lines = change((fs.read(LOG) as string).split("\n").slice(0, -1));
      fs.create(LOG);
      fs.append(LOG, lines.map((l) => `${l}\n`).join(""));
      expect(() => h.lines(4_000, 1), what).toThrow("d/log.ndjson: record 4000 can't be read any more");
      expect(h.lines(1, 5), what).toEqual([1, 2, 3, 4, 5].map((seq) => encodeEvent(event(seq))));
      expect(h.lines(n, 1), what).toEqual([encodeEvent(event(n))]);
    }
    const { fs, h } = history(n);
    fs.remove(LOG);
    expect(() => h.lines(1, 1)).toThrow(DamagedHistoryError);
  });
});
