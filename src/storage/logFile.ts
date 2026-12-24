// READING A LOG PIECE BY PIECE (D66). A log grows as long as its market lives, so nothing here holds more of it at once than one
// piece, or one record if that is longer. A file can be longer than the longest text that a program can have.
//
// A newline is one byte, and in UTF-8 no other character has this byte in it. So the file can be cut at newlines first, and
// turned into text after that.

import { crcOfBytes } from "../log/crc32.js";
import { LogScan, parseEventLine } from "../log/eventLog.js";
import { QuickRecord } from "../log/quickRecord.js";
import { err, ok, type Result, type SequencedEvent } from "../domain/types.js";
import type { FileSystem, OpenFile } from "./fs.js";
import { nodeFs } from "./nodeFs.js";

/** So many bytes are read at once. */
export const PIECE = 1 << 20;
/** No text is longer than this in V8, the engine of Node and Chrome. The writer makes a record as one text, so no record is longer. */
export const LONGEST_TEXT = 2 ** 29 - 24;
const NEWLINE = 0x0a;

const decoder = new TextDecoder("utf-8", { ignoreBOM: true }); // it would drop this mark, and a record with one in front is damaged
/** The text of some bytes. One that is no text becomes U+FFFD. */
export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes);

/**
 * Visit the lines of `file` from byte `from` on, each without its newline, until `visit` returns false. A line that can't be a
 * text, because it is too long or has characters that no record has, is `undefined`.
 * Returns true if something is behind the last newline.
 * `quick` gets the first go at every line, as bytes: where it begins, and where the last whole line in `bytes` ends. It returns where
 * the next line begins, or 0 if `visit` has to take this one (D78).
 */
export function eachLine(file: OpenFile, from: number, visit: (line: string | undefined) => boolean, piece = PIECE, longest = LONGEST_TEXT, quick?: (bytes: Uint8Array, from: number, end: number) => number): boolean {
  let length = piece;
  for (let at = from; at < file.size; ) {
    const bytes = file.read(at, at + length);
    if (bytes.length === 0) throw new Error("the file has become shorter while it was read");
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    if (end > 0 && quick !== undefined) {
      for (let pos = 0; pos < end; ) {
        const next = quick(bytes, pos, end);
        if (next === 0) {
          const newline = bytes.indexOf(NEWLINE, pos);
          if (!visit(textOf(bytes.subarray(pos, newline)))) return false;
          pos = newline + 1;
        } else pos = next;
      }
      at += end;
      length = piece;
    } else if (end > 0) {
      const text = textOf(bytes.subarray(0, end));
      for (let pos = 0; pos < text.length; ) {
        const newline = text.indexOf("\n", pos);
        if (!visit(text.slice(pos, newline))) return false;
        pos = newline + 1;
      }
      at += end;
      length = piece;
    } else if (at + bytes.length >= file.size) {
      return true;
    } else if (length < longest && !hasControlCharacter(bytes)) {
      length = Math.min(2 * length, longest); // the line is longer than this piece: look at more of it
    } else {
      const newline = nextNewline(file, at + bytes.length, piece);
      if (newline === undefined) return true;
      if (!visit(undefined)) return false;
      at = newline + 1;
      length = piece;
    }
  }
  return false;
}

/** JSON has none of these in a text and only tabs and line ends between its parts. Zeros, for example, are what is left of a write that never got to the disk. */
const hasControlCharacter = (bytes: Uint8Array): boolean => bytes.some((b) => b < 0x20 && b !== 0x09 && b !== 0x0d);

function nextNewline(file: OpenFile, from: number, piece: number): number | undefined {
  for (let at = from; at < file.size; at += piece) {
    const k = file.read(at, at + piece).indexOf(NEWLINE);
    if (k !== -1) return at + k;
  }
  return undefined;
}

/** Gets the records of a log one after the other. */
export type RecordReader = {
  /** A usual record, in the fields of `r`. `bytes` are only good during this call. */
  readonly quick: (r: QuickRecord, bytes: Uint8Array, length: number) => void;
  /** Any other one. */
  readonly event: (event: SequencedEvent, line: string) => void;
};

/**
 * The longest valid prefix of a log file (D41), from the record behind `start` on. With `most` it ends after so many records, although
 * the file may go on.
 */
export function readRecords(file: OpenFile, reader: RecordReader, start: { readonly count: number; readonly length: number } = { count: 0, length: 0 }, most = Infinity, piece = PIECE): LogScan {
  const scan = new LogScan(reader.event);
  scan.count = start.count;
  scan.validLength = start.length;
  if (scan.count >= most) return scan;
  const record = new QuickRecord();
  let enough = false;
  const quick = (bytes: Uint8Array, from: number, end: number): number => {
    if (enough) return 0;
    const next = record.read(bytes, from, end);
    if (next === 0 || !scan.takeRead(record.seq, next - from)) return 0;
    reader.quick(record, bytes, next - from);
    enough = scan.count >= most;
    return next;
  };
  const visit = (line: string | undefined): boolean => !enough && scan.take(line) && !(enough = scan.count >= most);
  if (eachLine(file, start.length, visit, piece, LONGEST_TEXT, quick)) scan.takeRest();
  return scan;
}

/** The longest valid prefix of a log file (D41). `each` gets every event in it, with its line. */
export function scanFile(file: OpenFile, each: (event: SequencedEvent, line: string) => void, piece = PIECE): LogScan {
  const quick = (r: QuickRecord, bytes: Uint8Array): void => each(r.event(bytes), textOf(bytes.subarray(r.from, r.to)));
  return readRecords(file, { quick, event: each }, undefined, Infinity, piece);
}

/** At most so many problems of one log are listed. */
const MOST_PROBLEMS = 100;

/**
 * Give every event of a log to `visit`, until it returns false. For programs that only look at a log, so they do not stop at the
 * first problem but list all of them (`readLog` does the same for a short log). After a problem `visit` gets no more events.
 */
export function readEvents(path: string, visit: (event: SequencedEvent) => boolean, fs: FileSystem = nodeFs): Result<void, string[]> {
  const problems: string[] = [];
  let more = 0; // problems that are not in the list
  const problem = (text: string): void => void (problems.length < MOST_PROBLEMS ? problems.push(text) : more++);
  let lineNo = 0;
  let blank = false; // the line before this one is empty; only the last one may be
  const found = fs.reading(path, (file) => {
    eachLine(withNewline(file), 0, (line) => {
      if (blank) problem(`line ${lineNo}: empty line`);
      lineNo++;
      blank = line?.trim() === "";
      if (blank) return true;
      const r = line === undefined ? err("not a record, and too long to be read") : parseEventLine(line);
      if (!r.ok) problem(`line ${lineNo}: ${r.error}`);
      return !r.ok || problems.length > 0 || visit(r.value);
    });
    return file.size > 0 && file.read(file.size - 1, file.size)[0] === NEWLINE;
  });
  if (found === undefined) return err([`no such file: ${path}`]);
  if (blank && found) problem(`line ${lineNo}: empty line`);
  return problems.length === 0 ? ok(undefined) : err(more === 0 ? problems : [...problems, `... and ${more} more`]);
}

/** The file with a newline at its end, if it has none. */
function withNewline(file: OpenFile): OpenFile {
  const { size } = file;
  if (size === 0 || file.read(size - 1, size)[0] === NEWLINE) return file;
  return {
    size: size + 1,
    read: (from, to) => {
      const bytes = file.read(from, Math.min(to, size));
      if (to <= size) return bytes;
      const more = new Uint8Array(bytes.length + 1);
      more.set(bytes);
      more[bytes.length] = NEWLINE;
      return more;
    },
  };
}

/** A checksum over everything from byte `from` on. */
export function checksum(file: OpenFile, from: number): number {
  let crc = 0;
  for (let at = from; at < file.size; at += PIECE) crc = crcOfBytes(file.read(at, at + PIECE), crc);
  return crc;
}

/** Is all of this text? A byte that is none reads as U+FFFD, whatever it was. */
export function isText(file: OpenFile): boolean {
  for (let at = 0; at < file.size; at += PIECE) if (textOf(file.read(at, at + PIECE)).includes("\ufffd")) return false;
  return true;
}

/** Is everything in `file` from byte `from` on the same as all of `other`? */
export function sameBytes(file: OpenFile, from: number, other: OpenFile): boolean {
  if (file.size - from !== other.size) return false;
  for (let at = 0; at < other.size; at += PIECE) {
    const [a, b] = [file.read(from + at, from + at + PIECE), other.read(at, at + PIECE)];
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  }
  return true;
}
