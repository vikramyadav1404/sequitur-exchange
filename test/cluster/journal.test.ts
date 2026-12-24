// The journal of a machine (D83): what is in it after a crash, and what it refuses.

import { describe, expect, it } from "vitest";
import { DamagedJournalError, encodeEntry, Journal, JOURNAL_NAME, MAX_WRITE, parseEntry, type Entry } from "../../src/cluster/journal.js";
import { MEMBER_NAME } from "../../src/cluster/member.js";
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
const sealed = (body: string): string => `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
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
      [event(9, 3, 4), "entry 8 of the journal: it has the number 9"], [event(8, 2, 4), "its term is 2, after 3"], [event(8, 4, 4), "term 4 does not start with its leader"],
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

  it("knows its base, its files and the newest event, wherever they are", () => {
    expect([JOURNAL_NAME, MEMBER_NAME]).toEqual(["journal.ndjson", "member.json"]);
    const fs = new MemoryFileSystem();
    const j = Journal.create(fs, DIR, { i: 120, t: 34, seq: 56 });
    expect([j.last(), j.lastSeq(), j.term(120), j.term(119), j.entry(120)]).toEqual([{ i: 120, t: 34 }, 56, 34, undefined, undefined]);
    j.append([event(121, 34, 57), note(122, 34)]);
    fs.crash();
    const again = Journal.open(fs, DIR) as Journal;
    expect([again.base(), again.last(), again.lastSeq(), all(again)]).toEqual([{ i: 120, t: 34, seq: 56 }, { i: 122, t: 34 }, 57, [event(121, 34, 57), note(122, 34)]]);
    // Shorter up to an entry that is no event: the newest event before it counts.
    expect(make().j.shortened(4).base()).toEqual({ i: 4, t: 1, seq: 1 });
    expect(make().j.shortened(2).base()).toEqual({ i: 2, t: 1, seq: 0 });
    // Everything can be dropped, too.
    const { fs: disk, j: whole } = make();
    whole.dropFrom(2);
    whole.append([begin(2, 5)]);
    disk.crash();
    expect(all(Journal.open(disk, DIR))).toEqual([begin(2, 5)]);
  });

  it("gives out as many entries as fit into so many characters, and always one", () => {
    const { j } = make();
    const size = (n: number): number => SOME.slice(0, n).reduce((s, e) => s + e.text.length + 60, 0);
    for (const n of [1, 2, 3, 5]) expect([j.after(1, size(n)).length, j.after(1, size(n) - 1).length]).toEqual([n, Math.max(1, n - 1)]);
    expect([j.after(1, 0).length, j.after(1, Infinity), j.after(4, size(6)), j.after(7, 10)]).toEqual([1, SOME, SOME.slice(3), []]);
  });

  it("writes many entries in pieces that a crash can damage only as a whole, and each piece is durable before the next one", () => {
    const { fs } = make();
    const did: string[] = [];
    const seen = new Proxy(fs, { get: (_, name) => (...a: unknown[]) => {
      if (name === "append" || name === "fsync") did.push(name === "append" ? `append ${Math.round((a[1] as string).length / 1e5)}` : name);
      return (fs[name as keyof MemoryFileSystem] as (...a: unknown[]) => unknown)(...a);
    } });
    const j = Journal.open(seen, DIR) as Journal;
    did.length = 0;
    const long = (i: number, size: number): Entry => ({ i, t: 3, kind: "note", text: JSON.stringify({ x: "x".repeat(size) }), seq: 0 });
    const more = [long(8, 400_000), long(9, 400_000), long(10, 400_000), long(11, 1_500_000), long(12, 100_000)];
    j.append(more);
    expect(did).toEqual(["append 8", "fsync", "append 4", "fsync", "append 15", "fsync", "append 1", "fsync"]);
    fs.crash();
    expect(all(Journal.open(fs, DIR))).toEqual([...SOME, ...more]);
    // Two that are only just too long for one write.
    const sizes: number[] = [];
    const { fs: disk } = make();
    const counting = new Proxy(disk, { get: (_, name) => (...a: unknown[]) => (name === "append" && sizes.push((a[1] as string).length), (disk[name as keyof MemoryFileSystem] as (...a: unknown[]) => unknown)(...a)) });
    const first = long(8, 500_000);
    const rest = MAX_WRITE - encodeEntry(first).length - 1;
    (Journal.open(counting, DIR) as Journal).append([first, long(9, rest - 30)]);
    expect([sizes.length, sizes.every((n) => n <= MAX_WRITE)]).toEqual([2, true]);
  });

  it("makes durable what it reads: it can come out of the cache of a system that has not written it yet", () => {
    const { fs } = make();
    fs.append(PATH, `${encodeEntry(event(8, 3, 4))}\n`); // the process has ended before its fsync, and the computer has not
    expect(Journal.open(fs, DIR)?.last()).toEqual({ i: 8, t: 3 });
    fs.crash();
    expect(Journal.open(fs, DIR)?.last()).toEqual({ i: 8, t: 3 });
  });

  it("is refused if an entry is missing, or if something is wrong that no crash leaves behind", () => {
    const { fs } = make();
    const text = fs.read(PATH) as string;
    const lines = text.split("\n").slice(0, -1);
    const open = (t: string): Journal | undefined => {
      const bad = new MemoryFileSystem();
      bad.create(PATH);
      bad.append(PATH, t);
      return Journal.open(bad, DIR);
    };
    const why = (t: string): string => {
      try {
        return `cut ${open(t)?.cut}`;
      } catch (e) {
        expect(e).toBeInstanceOf(DamagedJournalError);
        return (e as Error).message;
      }
    };
    const refused = (problem: string): string => `m/journal.ndjson is damaged: ${problem}. This machine may have told others that it has this entry, so it can't take part any more. No file was changed. Copy its directory away, and let an empty one take its place (docs/cluster.md).`;
    expect(why(`${lines.filter((_, k) => k !== 3).join("\n")}\n`)).toBe(refused("entry 4: it has the number 5"));
    expect(why(`${lines.slice(0, 6).join("\n")}\nxx\n`)).toBe(refused("entry 7: wrong checksum"));
    // The whole last record is there, and behind it something else than its newline (B43: not noticed if it was an event).
    for (const [n, i] of [[7, 7], [6, 6], [4, 4]] as const) expect(why(`${lines.slice(0, n).join("\n")}x`), `entry ${i}`).toBe(refused(`entry ${i}: it is not complete`));
    expect(why(`${text.slice(0, -1)}`)).toBe(`cut ${(lines.at(-1) as string).length}`);
    // More than one write can leave behind.
    expect(why(text + "x".repeat(MAX_WRITE))).toBe(`cut ${MAX_WRITE}`);
    expect(why(text + "x".repeat(MAX_WRITE + 1))).toBe(refused("entry 8: it is not complete"));
    expect(() => open("")).toThrow("m/journal.ndjson: its first line can't be read. No file was changed.");
    expect(() => open(text.slice(0, 40))).toThrow("its first line can't be read");
    for (const body of ['{"journal":2,"base":{"i":0,"t":0,"seq":0}}', '{"journal":1,"base":{"i":0,"t":0,"seq":0}}x}', '{"x":1,{"journal":1,"base":{"i":0,"t":0,"seq":0}}']) expect(() => open(`${sealed(body)}\n`), body).toThrow("its first line can't be read");
  });

  it("tells sectors that never got to the disk from other damage", () => {
    // One write of many entries behind a very short beginning. Sector 0 has the first line of the file and the beginning of this write.
    const fs = new MemoryFileSystem();
    const j = Journal.create(fs, DIR, { i: 0, t: 0, seq: 0 });
    const start = (fs.read(PATH) as string).length;
    const many = [begin(1, 1), ...Array.from({ length: 30 }, (_, k) => event(2 + k, 1, 1 + k))];
    j.append(many);
    const text = fs.read(PATH) as string;
    const zeros = (t: string, from: number, to: number): string => t.slice(0, from) + "\0".repeat(to - from) + t.slice(to);
    const cut = (t: string): number | undefined => {
      const disk = new MemoryFileSystem();
      disk.create(PATH);
      disk.append(PATH, t);
      return Journal.open(disk, DIR)?.cut;
    };
    expect(start).toBeLessThan(256);
    expect(text.length).toBeGreaterThan(5 * 512);
    for (const s of [1, 2, 3, 4]) expect(cut(zeros(text, s * 512, (s + 1) * 512)), `sector ${s}`).toBeGreaterThan(0);
    expect(cut(zeros(text, 512, 4 * 512))).toBeGreaterThan(0);
    expect(cut(text.slice(0, 1_024) + "\0".repeat(700))).toBeGreaterThan(0); // the end is missing, and something was made longer before it was written
    const damaged = (t: string, what: string): void => expect(() => cut(t), what).toThrow(DamagedJournalError);
    const flip = (t: string, at: number): string => t.slice(0, at) + String.fromCharCode(t.charCodeAt(at) ^ 1) + t.slice(at + 1);
    damaged(zeros(text, 512, 1_000), "half of a sector");
    damaged(zeros(text, 600, 1_024), "the other half");
    damaged(zeros(text, 520, 3 * 512), "all but the first bytes of a sector, and the next one");
    damaged(zeros(zeros(text, 600, 700), 3 * 512, 4 * 512), "a part of a sector, and later a whole one");
    damaged(flip(zeros(text, 4 * 512, 5 * 512), start + 10), "a changed line, and much later a sector that is missing");
    damaged(flip(text, start + 10), "a changed line");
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
      expect(() => Journal.open(bad, DIR), `byte ${at}`).toThrow(DamagedJournalError);
      expect(bad.read(PATH)).toBe(changed);
    }
  });

  it("an entry is read exactly as it was written, and nothing else is one", () => {
    for (const e of SOME) expect(parseEntry(encodeEntry(e))).toEqual({ ok: true, value: e });
    expect(parseEntry(encodeEntry({ i: 123, t: 45, kind: "begin", text: "3" }))).toEqual({ ok: true, value: { ...begin(123, 45), text: "3" } });
    const old = '{"v":2,"seq":1,"ts":0,"command":{"type":"Cancel","orderId":1}}';
    expect(parseEntry(sealed(`{"i":1,"t":1,"event":${old}}`))).toEqual({ ok: false, error: "an event of another format" });
    expect(parseEntry(sealed('{"i":1,"t":1,"event":{"v":3,"seq":1}}'))).toEqual({ ok: false, error: expect.stringMatching(/^event: ./) });
    for (const text of ["12", "41", "0", "4"]) expect(parseEntry(sealed(`{"i":1,"t":1,"begin":${text}}`))).toEqual({ ok: false, error: "not a begin" });
    expect(parseEntry(sealed('{"x":1,{"i":1,"t":1,"begin":1}'))).toEqual({ ok: false, error: "not an entry of a journal" });
    for (const body of ['{"i":0,"t":1,"begin":1}', '{"i":1,"t":0,"begin":1}', '{"i":1,"t":1,"begin":4}', '{"i":1,"t":1,"note":5}', '{"i":1,"t":1,"other":{}}', '{"i":1,"t":1,"event":{"v":3,"seq":1}}', '{"i":1,"t":1,"note":{"a":1}'] as const) {
      expect(parseEntry(sealed(body)).ok, body).toBe(false);
    }
    expect(parseEntry('{"i":1,"t":1,"begin":1}')).toEqual({ ok: false, error: "wrong checksum" });
  });
});
