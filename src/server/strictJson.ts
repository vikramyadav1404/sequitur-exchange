// JSON THAT CAN BE READ IN ONLY ONE WAY (D77). JSON.parse takes some texts that another program reads differently: with a field that is
// there twice it silently keeps the last one, and bytes that are no UTF-8 become a replacement character before it sees them. A command
// that a proxy, a log viewer and the engine understand differently must not get in.

import { err, ok, type Result } from "../domain/types.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function parseStrict(bytes: Uint8Array): Result<unknown> {
  let text: string;
  let value: unknown;
  try {
    text = utf8.decode(bytes);
    value = JSON.parse(text);
  } catch {
    return err("the body is not JSON");
  }
  // A string that is followed by a colon is the name of a field. If there are more of these than fields, one was there twice.
  const names = text.match(/"(?:[^"\\]|\\.)*"\s*:?/g)?.filter((s) => s.endsWith(":")).length ?? 0;
  return names === count(value) ? ok(value) : err("a field is there twice");
}

/** How many fields there are, on all levels. Not recursive: a text can be nested deeper than calls can be. */
function count(value: unknown): number {
  const open = [value];
  let n = 0;
  while (open.length > 0) {
    const x = open.pop();
    if (typeof x !== "object" || x === null) continue;
    if (!Array.isArray(x)) n += Object.keys(x).length;
    for (const inner of Object.values(x)) open.push(inner);
  }
  return n;
}
