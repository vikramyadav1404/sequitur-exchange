// WHAT COMES AFTER THE LAST GOOD RECORD OF A LOG (D63)? Recovery has to know if a crash can have left it there, or if it was
// complete once and is damaged now.
//
// The writer appends a record with one write, and with fsync per event it makes the record durable before it writes the next
// one. So a crash can leave one record there that is not complete: its end is missing, or one of its sectors never got to the
// disk and reads as zeros. Nobody was told that this command counts. Whatever else is there was complete, and with it maybe
// events that were confirmed. If in doubt, the answer is "damaged": that only costs a question to the operator.

import { parseEventLine } from "../log/eventLog.js";

/** The length of the longest record, with its newline, apart from a ConfigSet with limits for many traders. */
export const LONGEST_RECORD = 323;
/** The start of a record with a ConfigSet, and no zeros in it. */
const LONG_CONFIG = /^\{"v":3,"seq":\d+,"ts":-?\d+,(?:"ref":"[\w-]+",)?"command":\{"type":"ConfigSet",[^\0]*$/;
/** A disk writes this many bytes as a whole or not at all, or a multiple of them. */
const SECTOR = 512;

/** Can `rest`, which begins at byte `at` of the log, be a write that a crash has cut short? */
export function isUnfinishedWrite(rest: string, at: number): boolean {
  const end = rest.indexOf("\n");
  if (end !== -1 && end < rest.length - 1) return false; // more than one line, and there is only one write at a time
  if (rest.length > LONGEST_RECORD && !LONG_CONFIG.test(rest)) return false; // there is room for more than one record
  if (beginsWithWholeRecord(rest)) return false;
  const parts = inSectors(rest, at);
  if (parts.some((p) => p.includes("\0") && !isZero(p))) return false; // no write leaves half a sector
  return end === -1 || parts.some(isZero);
}

/** Is there a whole record, and then something that is no newline? Then the newline was written, too, and is damaged. */
function beginsWithWholeRecord(rest: string): boolean {
  const m = /,"crc":"[0-9a-f]{8}"\}(?=[^\0\n])/.exec(rest);
  return m !== null && parseEventLine(rest.slice(0, m.index + m[0].length)).ok;
}

const isZero = (text: string): boolean => /^\0+$/.test(text);

/** The text, cut where a new sector of the file begins. */
function inSectors(text: string, at: number): string[] {
  const parts: string[] = [];
  for (let from = 0; from < text.length; ) {
    const to = from + SECTOR - ((at + from) % SECTOR);
    parts.push(text.slice(from, to));
    from = to;
  }
  return parts;
}

/** The records in `rest` that can still be read: how many there are, and the numbers of the first and the last one. */
export function goodRecords(rest: string): { readonly count: number; readonly first: number; readonly last: number } | undefined {
  const seqs = rest
    .split("\n")
    .slice(0, -1)
    .flatMap((line) => {
      const r = parseEventLine(line);
      return r.ok ? [r.value.seq] : [];
    });
  const [first, last] = [seqs[0], seqs.at(-1)];
  return first === undefined || last === undefined ? undefined : { count: seqs.length, first, last };
}
