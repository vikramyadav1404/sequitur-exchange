// The journal of a machine (D83): what is in it after a crash, and what it refuses.

import { describe, expect, it } from "vitest";
import { DamagedJournalError, encodeEntry, Journal, JOURNAL_NAME, parseEntry, type Entry } from "../../src/cluster/journal.js";
import { crc32 } from "../../src/log/crc32.js";
import { encodeEvent } from "../../src/log/eventLog.js";
import { Rand } from "../../src/sim/rand.js";
import { MemoryFileSystem, type FileSystem } from "../../src/storage/fs.js";

const DIR = "m";
const PATH = `${DIR}/${JOURNAL_NAME}`;
const event = (i: number, t: number, seq: number): Entry => ({ i, t, kind: "event", seq, text: encodeEvent({ seq, ts: 7, command: { type: "Cancel", orderId: seq } } as never) });
const begin = (i: number, t: number): Entry => ({ i, t, kind: "begin", text: "2", seq: 0 });
const note = (i: number, t: number): Entry => ({ i, t, kind: "note", text: '{"name":"Asha","claim":5}', seq: 0 });
const SOME = [begin(2, 1), event(3, 1, 1), note(4, 1), event(5, 1, 2), begin(6, 3), event(7, 3, 3)];
const make = (entries = SOME): { fs: MemoryFileSystem; j: Journal } => {
  const fs = new MemoryFileSystem();
  const j = Journal.create(fs, DIR, { i: 1, t: 0, seq: 0 });
  j.append(entries);
  return { fs, j };
};
const all = (j: Journal | undefined): Entry[] => j?.after(j.base().i, Infinity) ?? [];

describe("the journal", () => {
  it("has the same entries after a power cut, and knows their terms and events", () => {
    const { fs } = make();
    fs.crash();
    const j = Journal.open(fs, DIR) as Journal;
    expect(all(j)).toEqual(SOME);
    expect([j.last(), j.lastSeq(), j.term(5), j.term(6), j.term(1), j.term(8), j.cut]).toEqual([{ i: 7, t: 3 }, 3, 1, 3, 0, undefined, 0]);
    expect(Journal.open(new MemoryFileSystem(), DIR)).toBeUndefined();
  });

  it("takes only the next entry: right number, term, first entry of a term, and event", () => {
    for (const [wrong, why] of [
      [event(9, 3, 4), "it has the number 9"], [event(8, 2, 4), "its term is 2, after 3"], [event(8, 4, 4), "term 4 does not start with its leader"],
      [begin(8, 3), "term 3 begins twice"], [event(8, 3, 5), "it has event 5 after event 3"],
    ] as const) {
      const { fs, j } = make();
      const before = fs.read(PATH);
      expect(() => j.append([wrong]), why).toThrow(why);
      expect(fs.read(PATH)).toBe(before);
    }
  });

  it("drops entries durably, and goes on behind the ones that are left", () => {
    const { fs, j } = make();
    j.dropFrom(5);
    j.dropFrom(9);
    fs.crash();
    expect(all(Journal.open(fs, DIR))).toEqual(SOME.slice(0, 3));
    j.append([begin(5, 4), event(6, 4, 2)]);
    fs.crash();
    expect(all(Journal.open(fs, DIR))).toEqual([...SOME.slice(0, 3), begin(5, 4), event(6, 4, 2)]);
  });

  it("can be made shorter, in one step, and still knows where it begins", () => {
    const { fs, j } = make();
    const short = j.shortened(5);
    expect([short.base(), short.last(), all(short)]).toEqual([{ i: 5, t: 1, seq: 2 }, { i: 7, t: 3 }, SOME.slice(4)]);
    fs.crash();
    const again = Journal.open(fs, DIR) as Journal;
    expect([again.base(), all(again), again.lastSeq()]).toEqual([{ i: 5, t: 1, seq: 2 }, SOME.slice(4), 3]);
    again.append([event(8, 3, 4)]);
    expect(Journal.open(fs, DIR)?.lastSeq()).toBe(4);
  });

  it("is never changed in place: after every step of a change it is the old one or the new one, and what is dropped is dropped for good first", () => {
    const steps = ["create", "append", "truncate", "rename", "fsync", "fsyncDir", "remove"];
    /** A disk that stops at step `stop`, and says what it was asked for. */
    const stopping = (fs: MemoryFileSystem, stop: number, did: string[] = []): FileSystem => new Proxy(fs, {
      get: (_, name) => (...a: unknown[]) => {
        if (steps.includes(String(name)) && did.push(`${String(name)} ${String(a[0])}`) > stop) throw new Error("stopped");
        return (fs[name as keyof MemoryFileSystem] as (...a: unknown[]) => unknown)(...a);
      },
    });
    let stop = 0;
    for (let isDone = false; !isDone; stop++) {
      for (const isPowerCut of [false, true]) {
        const { fs } = make();
        try {
          (Journal.open(stopping(fs, stop + 1), DIR) as Journal).shortened(5); // the first step is the fsync of `open`
          isDone = true;
        } catch (e) {
          expect((e as Error).message).toBe("stopped");
        }
        if (isPowerCut) fs.crash();
        const j = Journal.open(fs, DIR) as Journal;
        expect([[1, SOME], [5, SOME.slice(4)]], `after step ${stop}`).toContainEqual([j.base().i, all(j)]);
      }
    }
    expect(stop).toBeGreaterThan(4);

    const did: string[] = [];
    const j = Journal.open(stopping(make().fs, Infinity, did), DIR) as Journal;
    did.length = 0;
    j.dropFrom(5);
    j.append([begin(5, 4)]);
    expect(did).toEqual([`truncate ${PATH}`, `fsync ${PATH}`, `append ${PATH}`, `fsync ${PATH}`]);
  });

  it("a write that a crash has cut short is cut off, wherever it ends, and what was durable stays", () => {
    const { fs, j } = make();
    const before = (fs.read(PATH) as string).length;
    const more = Array.from({ length: 12 }, (_, k) => event(8 + k, 3, 4 + k));
    j.append(more);
    const text = fs.read(PATH) as string;
    for (let end = before; end <= text.length; end++) {
      const cut = new MemoryFileSystem();
      cut.create(PATH);
      cut.append(PATH, text.slice(0, end));
      const k = Journal.open(cut, DIR) as Journal;
      expect(all(k)).toEqual([...SOME, ...more].slice(0, k.size()));
      expect(k.size()).toBeGreaterThanOrEqual(SOME.length);
      expect(cut.read(PATH)).toBe(text.slice(0, end - k.cut));
    }
    // The same if a whole sector of this write never got to the disk.
    for (let from = Math.ceil(before / 512) * 512; from < text.length; from += 512) {
      const hole = new MemoryFileSystem();
      hole.create(PATH);
      hole.append(PATH, text.slice(0, from) + "\0".repeat(Math.min(512, text.length - from)) + text.slice(from + 512));
      const k = Journal.open(hole, DIR) as Journal;
      expect([k.cut > 0, all(k)]).toEqual([true, [...SOME, ...more].slice(0, k.size())]);
      expect(k.size()).toBeGreaterThanOrEqual(SOME.length);
    }
  });

  it("every changed bit is noticed: the journal is refused, and no file is changed", () => {
    const { fs } = make();
    const text = fs.read(PATH) as string;
    const rand = new Rand(6);
    for (let at = 0; at < text.length; at++) {
      const changed = text.slice(0, at) + String.fromCharCode(text.charCodeAt(at) ^ (1 << rand.int(0, 6))) + text.slice(at + 1);
      const bad = new MemoryFileSystem();
      bad.create(PATH);
      bad.append(PATH, changed);
      // Only the newline at the very end can't be told from one that was never written. Then nothing is lost, because the record itself is whole.
      if (at === text.length - 1) continue;
      expect(() => Journal.open(bad, DIR), `byte ${at}`).toThrow(DamagedJournalError);
      expect(bad.read(PATH)).toBe(changed);
    }
  });

  it("an entry is read exactly as it was written, and nothing else is one", () => {
    for (const e of SOME) expect(parseEntry(encodeEntry(e))).toEqual({ ok: true, value: e });
    const sealed = (body: string): string => `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
    for (const body of ['{"i":0,"t":1,"begin":1}', '{"i":1,"t":0,"begin":1}', '{"i":1,"t":1,"begin":4}', '{"i":1,"t":1,"note":5}', '{"i":1,"t":1,"other":{}}', '{"i":1,"t":1,"event":{"v":3,"seq":1}}', '{"i":1,"t":1,"note":{"a":1}'] as const) {
      expect(parseEntry(sealed(body)).ok, body).toBe(false);
    }
    expect(parseEntry('{"i":1,"t":1,"begin":1}')).toEqual({ ok: false, error: "wrong checksum" });
  });
});
