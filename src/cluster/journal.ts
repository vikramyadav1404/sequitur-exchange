// THE JOURNAL OF ONE MACHINE IN A CLUSTER (D83). What the leader wants to become part of the market is written here first, on every machine,
// with the term in which it was written. Only what is COMMITTED goes from here into the log of the market (log.ndjson), whose format stays as
// it was. So the end of a journal may be dropped if another leader has something else there, and the log of the market never is.
//
// The file `journal.ndjson`, one record per line, each with a checksum over the rest of its line as in the log (D38):
//   {"journal":1,"base":{"i":0,"t":0,"seq":0},"crc":"..."}       the first line. Entries 1 to i are not here any more: they are in the market
//   {"i":1,"t":1,"begin":2,"crc":"..."}                          machine 2 is the leader of term 1. Every leader begins with such an entry
//   {"i":2,"t":1,"event":{"v":3,"seq":1,...},"crc":"..."}        an event, exactly as it will be in the log
//   {"i":3,"t":1,"note":{"name":"Asha","claim":17},"crc":"..."}  a line for `names.key` (D75), which has to be on all machines, too
// Entries have numbers of their own (i), because not every entry is an event. `seq` at the base is the last event that is not here any more.

import { crc32 } from "../log/crc32.js";
import { parseEventLine } from "../log/eventLog.js";
import { err, ok, type Result } from "../domain/types.js";
import { joinPath, writeWhole, type FileSystem } from "../storage/fs.js";

export const JOURNAL_NAME = "journal.ndjson";
/** At most so many characters are written at once, so what a crash can damage is not longer. */
export const MAX_WRITE = 1 << 20;
/** A disk writes so many bytes as a whole or not at all, or a multiple of them. */
const SECTOR = 512;

export type Kind = "begin" | "event" | "note";
/** `text` is JSON: the number of the leader, the event as in the log, or a line for `names.key`. `seq` only for an event. */
export type Entry = { readonly i: number; readonly t: number; readonly kind: Kind; readonly text: string; readonly seq: number };
/** A place in the journal: an entry and its term. Two journals with the same term at the same place are the same up to there. */
export type Place = { readonly i: number; readonly t: number };
export type Base = Place & { readonly seq: number };

/** The journal is damaged: something that this machine has promised to keep is gone or changed. Nothing was changed. */
export class DamagedJournalError extends Error {}

export function encodeEntry({ i, t, kind, text }: Omit<Entry, "seq">): string {
  return sealed(`{"i":${i},"t":${t},"${kind}":${text}}`);
}

const ENTRY = /^\{"i":([1-9]\d{0,15}),"t":([1-9]\d{0,15}),"(begin|event|note)":(.+)\}$/;
/** Read one record of a journal, or of a message from another machine. Everything is checked: nobody may put anything else into the market. */
export function parseEntry(line: string): Result<Entry> {
  const body = opened(line);
  if (body === undefined) return err("wrong checksum");
  const m = ENTRY.exec(body);
  if (m === null) return err("not an entry of a journal");
  const [, i, t, kind, text] = m as unknown as [string, string, string, Kind, string];
  const place = { i: Number(i), t: Number(t) };
  if (kind === "event") {
    const e = parseEventLine(text);
    if (!e.ok) return err(`event: ${e.error}`);
    if (!text.startsWith('{"v":3,')) return err("an event of another format");
    return ok({ ...place, kind, text, seq: e.value.seq });
  }
  if (kind === "begin" ? !/^[1-3]$/.test(text) : !isJson(text)) return err(`not a ${kind}`);
  return ok({ ...place, kind, text, seq: 0 });
}

const CRC = /,"crc":"([0-9a-f]{8})"\}$/;
const sealed = (body: string): string => `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
function opened(line: string): string | undefined {
  const m = CRC.exec(line);
  if (m === null) return undefined;
  const body = `${line.slice(0, m.index)}}`;
  return crc32(body) === m[1] ? body : undefined;
}
function isJson(text: string): boolean {
  try {
    return typeof JSON.parse(text) === "object" && !text.includes("\n");
  } catch {
    return false;
  }
}
const encodeBase = ({ i, t, seq }: Base): string => sealed(`{"journal":1,"base":{"i":${i},"t":${t},"seq":${seq}}}`);
function parseBase(line: string): Base | undefined {
  const m = /^\{"journal":1,"base":\{"i":(\d+),"t":(\d+),"seq":(\d+)\}\}$/.exec(opened(line) ?? "");
  return m === null ? undefined : { i: Number(m[1]), t: Number(m[2]), seq: Number(m[3]) };
}

export class Journal {
  private entries: Entry[] = [];
  /** Where each of them begins in the file. */
  private starts: number[] = [];
  private length = 0;
  private readonly path: string;

  private constructor(
    private readonly fs: FileSystem,
    private readonly dir: string,
    private from: Base,
    /** Characters of a write that a crash had cut short. Nobody was told that they are here. */
    readonly cut: number,
  ) {
    this.path = joinPath(dir, JOURNAL_NAME);
  }

  /** A new journal that begins behind `base`. It takes the place of an old one, as a whole or not at all. */
  static create(fs: FileSystem, dir: string, base: Base, entries: readonly Entry[] = []): Journal {
    const j = new Journal(fs, dir, base, 0);
    const lines = [encodeBase(base), ...entries.map(encodeEntry)].map((l) => `${l}\n`);
    writeWhole(fs, dir, JOURNAL_NAME, (tmp) => {
      fs.create(tmp);
      fs.append(tmp, lines.join(""));
    });
    j.length = (lines[0] as string).length;
    entries.forEach((e, k) => j.took(e, (lines[k + 1] as string).length));
    return j;
  }

  /** The journal in `dir`; undefined if there is none. Throws, and changes nothing, if it is damaged. */
  static open(fs: FileSystem, dir: string): Journal | undefined {
    const path = joinPath(dir, JOURNAL_NAME);
    const text = fs.read(path);
    if (text === undefined) return undefined;
    const first = text.indexOf("\n");
    const base = first === -1 ? undefined : parseBase(text.slice(0, first));
    if (base === undefined) throw new DamagedJournalError(`${path}: its first line can't be read. No file was changed.`);
    const entries: [Entry, number][] = [];
    let at = first + 1;
    let last: Place & { seq: number } = base;
    let problem: string | undefined;
    while (at < text.length) {
      const end = text.indexOf("\n", at);
      const r = end === -1 ? err("it is not complete") : parseEntry(text.slice(at, end));
      const why = r.ok ? follows(last, r.value) : r.error;
      if (why !== undefined || !r.ok) {
        problem = `entry ${last.i + 1}: ${why}`;
        break;
      }
      entries.push([r.value, end + 1 - at]);
      last = { ...r.value, seq: r.value.kind === "event" ? r.value.seq : last.seq };
      at = end + 1;
    }
    const rest = text.slice(at);
    if (problem !== undefined && !canBeUnfinishedWrite(rest, at)) {
      throw new DamagedJournalError(
        `${path} is damaged: ${problem}. This machine may have told others that it has this entry, so it can't take part any more. No file was changed. ` +
          `Copy its directory away, and let an empty one take its place (docs/cluster.md).`,
      );
    }
    const j = new Journal(fs, dir, base, rest.length);
    j.length = first + 1;
    for (const [e, length] of entries) j.took(e, length);
    if (rest !== "") fs.truncate(path, at);
    fs.fsync(path); // some of what was just read may only be in the cache of the system
    return j;
  }

  /** Everything up to here is not in the journal any more. */
  base(): Base {
    return this.from;
  }
  last(): Place {
    const { i, t } = this.entries.at(-1) ?? this.from;
    return { i, t };
  }
  /** The last event that is in the journal, or before it. */
  lastSeq(): number {
    for (let k = this.entries.length - 1; k >= 0; k--) if (this.entries[k]?.kind === "event") return (this.entries[k] as Entry).seq;
    return this.from.seq;
  }
  /** The term of entry `i`; undefined if it is not here. The base counts. */
  term(i: number): number | undefined {
    return i === this.from.i ? this.from.t : this.entry(i)?.t;
  }
  entry(i: number): Entry | undefined {
    return this.entries[i - this.from.i - 1];
  }
  /** At most `characters` of the entries behind `i`, but at least one if there is one. */
  after(i: number, characters: number): Entry[] {
    const out: Entry[] = [];
    let room = characters;
    for (let k = i - this.from.i; k < this.entries.length; k++) {
      const e = this.entries[k] as Entry;
      room -= e.text.length + 60;
      if (out.length > 0 && room < 0) break;
      out.push(e);
    }
    return out;
  }
  size(): number {
    return this.entries.length;
  }

  /** Write entries behind the last one. They are on the disk when this returns. */
  append(entries: readonly Entry[]): void {
    let last: Base = { ...this.last(), seq: this.lastSeq() };
    for (const e of entries) {
      const why = follows(last, e);
      if (why !== undefined) throw new Error(`entry ${last.i + 1} of the journal: ${why}`);
      last = { ...e, seq: e.kind === "event" ? e.seq : last.seq };
    }
    for (let k = 0; k < entries.length; ) {
      const lines: string[] = [];
      const from = k;
      for (let n = 0; k < entries.length && (n === 0 || n + (entries[k] as Entry).text.length + 60 < MAX_WRITE); k++) {
        lines.push(`${encodeEntry(entries[k] as Entry)}\n`);
        n += (lines.at(-1) as string).length;
      }
      this.fs.append(this.path, lines.join(""), this.length);
      this.fs.fsync(this.path);
      lines.forEach((l, n) => this.took(entries[from + n] as Entry, l.length));
    }
  }

  /** Drop entry `i` and everything behind it. This is durable before anything else is written there. */
  dropFrom(i: number): void {
    const k = i - this.from.i - 1;
    const at = this.starts[k];
    if (k < 0 || at === undefined) return;
    this.fs.truncate(this.path, at);
    this.fs.fsync(this.path);
    this.entries.length = this.starts.length = k;
    this.length = at;
  }

  /** The same journal without the entries up to `i`. Only for entries that the market has. */
  shortened(i: number): Journal {
    const k = i - this.from.i;
    const gone = this.entries.slice(0, k);
    const seq = gone.reduce((s, e) => (e.kind === "event" ? e.seq : s), this.from.seq);
    return Journal.create(this.fs, this.dir, { i, t: this.term(i) as number, seq }, this.entries.slice(k));
  }

  private took(e: Entry, length: number): void {
    this.entries.push(e);
    this.starts.push(this.length);
    this.length += length;
  }
}

/** Why `e` can't be the entry behind `last`; undefined if it can. */
export function follows(last: Base, e: Entry): string | undefined {
  if (e.i !== last.i + 1) return `it has the number ${e.i}`;
  if (e.t < last.t) return `its term is ${e.t}, after ${last.t}`;
  if (e.t > last.t !== (e.kind === "begin")) return e.kind === "begin" ? `term ${e.t} begins twice` : `term ${e.t} does not start with its leader`;
  if (e.kind === "event" && e.seq !== last.seq + 1) return `it has event ${e.seq} after event ${last.seq}`;
  return undefined;
}

/** Is there a whole record, and then something that is no newline? An event has a checksum of its own inside, so the first one need not be the end (B43). */
function isWholeWithMore(line: string): boolean {
  const checksum = /,"crc":"[0-9a-f]{8}"\}/g;
  for (let n = 0; n < 2 && checksum.test(line); n++) if (checksum.lastIndex < line.length && parseEntry(line.slice(0, checksum.lastIndex)).ok) return true;
  return false;
}

/**
 * Can a crash have left `rest`, from byte `at` on? One write can hold several entries, and it is not durable before all of it is. So its end can
 * be missing, and whole sectors of it can read as zeros. A line that is wrong in another way was complete once (compare src/storage/logEnd.ts).
 */
function canBeUnfinishedWrite(rest: string, at: number): boolean {
  if (rest.length > MAX_WRITE) return false;
  const end = rest.indexOf("\n");
  const line = end === -1 ? rest : rest.slice(0, end);
  if (end === -1 && !line.includes("\0")) return !isWholeWithMore(line);
  for (let from = 0; from < rest.length; ) {
    const to = from + SECTOR - ((at + from) % SECTOR);
    const part = rest.slice(from, to);
    if (/^\0+$/.test(part)) return from <= line.length; // the first wrong line has lost this sector
    if (part.includes("\0")) return false; // no write leaves half a sector
    from = to;
  }
  return false;
}
