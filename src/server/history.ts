// THE LOG FOR EVERYBODY WHO ASKS FOR IT (D67). Most clients want the newest records, so those are kept in memory. The others are
// read from the file when somebody asks. For that it is enough to know where every BLOCK-th record begins, so the memory for
// this hardly grows with the log.

import { encodeEvent, isRecord, parseEventLine } from "../log/eventLog.js";
import type { FileSystem } from "../storage/fs.js";
import { textOf } from "../storage/logFile.js";

/** At least so many of the newest records are in memory, and at most twice as many. */
export const RECENT = 4096;
const BLOCK = 256;

/** An old record can't be read from the file any more. The market is still right: its state does not come from there. */
export class DamagedHistoryError extends Error {}

export class History {
  /** Where the records number 1, 1 + BLOCK, 1 + 2 * BLOCK, ... begin in the file. */
  private readonly places: number[] = [];
  private recent: string[] = [];
  private count = 0;
  private length = 0;

  constructor(
    private readonly fs: FileSystem,
    private readonly path: string,
  ) {}

  /** The next record is in the log now: its line in the file. */
  add(line: string): void {
    this.skip(line.length + 1);
    this.recent.push(line);
    if (this.recent.length === 2 * RECENT) this.recent = this.recent.slice(RECENT);
  }

  /** The next record is in the file already, with so many characters. It is read when somebody asks for it. Only before the first `add`. */
  skip(length: number): void {
    if (this.count % BLOCK === 0) this.places.push(this.length);
    this.count++;
    this.length += length;
  }

  /** How many records there are. */
  last(): number {
    return this.count;
  }
  /** How long the log is. */
  bytes(): number {
    return this.length;
  }

  /** The records number `first` to `first + n - 1`, as far as there are so many, each as one line of format v3. */
  lines(first: number, n: number): string[] {
    const inFile = this.count - this.recent.length; // so many are not in memory
    const from = first - 1; // so many come before the ones that are wanted
    const to = Math.min(this.count, from + n);
    const old = from < inFile ? this.read(from, Math.min(to, inFile)) : [];
    const recent = this.recent.slice(Math.max(0, from - inFile), Math.max(0, to - inFile));
    return [...old, ...recent].map((line, i) => this.asV3(line, first + i, i < old.length));
  }

  /** The lines after number `from`, up to number `to`, from the file. */
  private read(from: number, to: number): string[] {
    const block = Math.floor(from / BLOCK);
    const end = this.places[Math.ceil(to / BLOCK)] ?? this.length;
    const text = this.fs.reading(this.path, (file) => textOf(file.read(this.places[block] as number, end))) ?? "";
    const lines = text.split("\n").slice(from - block * BLOCK, to - block * BLOCK);
    while (lines.length < to - from) lines.push(""); // the file has lost them
    return lines;
  }

  /** The line as it is; or the same event as this version writes it, if an older one has written it. */
  private asV3(line: string, seq: number, check: boolean): string {
    if (check ? isRecord(line, seq) : line.startsWith('{"v":3,')) return line;
    const r = parseEventLine(line);
    if (r.ok && r.value.seq === seq) return encodeEvent(r.value);
    throw new DamagedHistoryError(`${this.path}: record ${seq} can't be read any more`);
  }
}
