// IS THIS STILL THE LOG THAT WAS WRITTEN (D97)? The checksum in every record finds what went wrong by accident. Whoever changes a record on purpose makes a
// new checksum, and then nothing shows it. So there is a file next to the log, `log.chain`, that is written as the log grows:
//
//   {"seq":100,"bytes":21034,"head":"<SHA-256 of the first 21034 bytes of the log>","crc":"9a3c01ff"}
//
// SHA-256 goes through its input piece by piece, and every step takes the result of the one before. So the head after event 100 stands for all events up to
// there, in their order: with one of them changed, gone, new, or in another place, it is another one, and so is every head behind it. It is a chain, but no record of the log
// has to be different for it, so logs from before D97 can have one, too. And everybody can make a head himself:
//
//   head -n 100 log.ndjson | sha256sum
//
// A head is only written when the log is on the disk up to there. So no crash leaves one that the log does not have. A line that is not whole is passed over: it
// was the last write before a power cut, and the heads before it and behind it say the same.
//
// WHAT IT CAN'T DO: there is no secret in it. Whoever can write into the folder and knows about this file can make a new one that fits to his log. Against
// him only a head helps that is somewhere else: `npm run chain -- <dir> --expect <seq>:<head>`.

import { createHash, type Hash } from "node:crypto";
import { crc32 } from "../log/crc32.js";
import { joinPath, writeWhole, type FileSystem } from "./fs.js";
import { PIECE } from "./logFile.js";

export const CHAIN_NAME = "log.chain";

/** `end`: the market was closed then, so nothing may be behind this event. */
export type Head = { readonly seq: number; readonly bytes: number; readonly head: string; readonly end?: boolean };

const LINE = /^(\{"seq":(\d{1,16}),"bytes":(\d{1,16}),"head":"([0-9a-f]{64})"(,"end":true)?),"crc":"([0-9a-f]{8})"\}$/;

export function encodeHead({ seq, bytes, head, end = false }: Head): string {
  const body = JSON.stringify({ seq, bytes, head, ...(end ? { end } : {}) });
  return `${body.slice(0, -1)},"crc":"${crc32(body)}"}`;
}
function parseHead(line: string): Head | undefined {
  const m = LINE.exec(line);
  if (m === null || crc32(`${m[1]}}`) !== m[6]) return undefined;
  return { seq: Number(m[2]), bytes: Number(m[3]), head: m[4] as string, end: m[5] !== undefined };
}

/** What the file says. `unreadable`: so many lines are no heads. Undefined if there is no such file. */
export function readHeads(fs: FileSystem, dir: string): { readonly heads: readonly Head[]; readonly unreadable: number; readonly isWhole: boolean } | undefined {
  const text = fs.read(joinPath(dir, CHAIN_NAME));
  if (text === undefined) return undefined;
  const lines = text.split("\n").filter((line) => line !== "");
  const heads = lines.flatMap((line) => parseHead(line) ?? []);
  return { heads, unreadable: lines.length - heads.length, isWhole: text === "" || text.endsWith("\n") };
}

/** Something in the log is not as it was when it was written, although every record in it is as a record should be (D97). Nothing was changed. */
export class ChangedLogError extends Error {}

export type Compared = {
  /** Has gone through the first `bytes` bytes. */
  readonly hash: Hash;
  /** The first head that is wrong, and the last right one before it. */
  readonly wrong: { readonly after: number; readonly upTo: number } | undefined;
  /** The furthest one that is beyond these bytes. */
  readonly ahead: Head | undefined;
};

/** Do these heads belong to the first `bytes` bytes of this file, which hold so many events? */
export function compare(fs: FileSystem, path: string, bytes: number, events: number, heads: readonly Head[]): Compared {
  const hash = createHash("sha256");
  const inOrder = [...heads].sort((a, b) => a.bytes - b.bytes);
  let after = 0;
  let wrong: Compared["wrong"];
  fs.reading(path, (file) => {
    let at = 0;
    const upTo = (end: number): void => {
      while (at < end) {
        const piece = file.read(at, Math.min(at + PIECE, end));
        if (piece.length === 0) throw new Error(`${path} has become shorter while it was read`);
        hash.update(piece);
        at += piece.length;
      }
    };
    for (const h of inOrder) {
      if (h.bytes > bytes) {
        if (h.seq <= events) wrong ??= { after, upTo: h.seq }; // the event is there, but the log needs less room up to it than before
        continue;
      }
      upTo(h.bytes);
      if (hash.copy().digest("hex") === h.head) after = Math.max(after, h.seq);
      else wrong ??= { after, upTo: h.seq };
    }
    upTo(bytes);
  });
  const last = inOrder.at(-1);
  return { hash, wrong, ahead: last !== undefined && last.bytes > bytes ? last : undefined };
}

/** What a program that opens a market should say about the chain. */
export type ChainNews = {
  /** There was no head, but the log had so many events. Nobody can say if they are as they were written. */
  readonly newAfter: number | undefined;
  readonly unreadable: number;
};

/** The chain of a market that is open. */
export class Chain {
  private last = 0; // the event of the newest head

  constructor(
    private readonly fs: FileSystem,
    private readonly dir: string,
    private readonly hash: Hash,
    private seq: number,
    private bytes: number,
  ) {}

  /** Go on with the file that is there, or begin one. To be called before the first new event. */
  begin(): ChainNews {
    const path = joinPath(this.dir, CHAIN_NAME);
    const found = readHeads(this.fs, this.dir);
    if (found === undefined) this.fs.create(path);
    else if (!found.isWhole) this.fs.append(path, "\n");
    const last = found?.heads.at(-1);
    this.last = last?.seq ?? 0;
    // The next event would make this line wrong, so it must not be the last one any more, also after a power cut.
    if (last?.end === true || this.last < this.seq) this.write(false);
    if (found === undefined || last?.end === true) this.fs.fsync(path);
    if (found === undefined) this.fs.fsyncDir(this.dir);
    return { newAfter: last === undefined && this.seq > 0 ? this.seq : undefined, unreadable: found?.unreadable ?? 0 };
  }

  /** The log has got this record, a line with its newline. */
  add(record: string): void {
    this.hash.update(record);
    this.seq++;
    this.bytes += record.length; // a record is ASCII
  }
  head(): Head {
    return { seq: this.seq, bytes: this.bytes, head: this.hash.copy().digest("hex") };
  }
  /** So many events have come since the newest head. */
  open(): number {
    return this.seq - this.last;
  }
  /** Write a head. Only when the log is on the disk up to here. */
  seal(): void {
    if (this.open() > 0) this.write(false);
  }
  /** The last one: the market is closed. */
  close(): void {
    this.write(true);
  }

  private write(end: boolean): void {
    this.fs.append(joinPath(this.dir, CHAIN_NAME), `${encodeHead({ ...this.head(), end })}\n`);
    this.last = this.seq;
  }
}

/** The heads that are left when somebody has accepted that the log ends earlier. The old file is kept under `stale`. */
export function shorten(fs: FileSystem, dir: string, bytes: number, stale: string): void {
  const heads = (readHeads(fs, dir)?.heads ?? []).filter((h) => h.bytes <= bytes);
  writeWhole(fs, dir, stale, (tmp) => fs.copyEnd(joinPath(dir, CHAIN_NAME), 0, tmp));
  writeWhole(fs, dir, CHAIN_NAME, (tmp) => (fs.create(tmp), fs.append(tmp, heads.map((h) => `${encodeHead({ ...h, end: false })}\n`).join(""))));
}
