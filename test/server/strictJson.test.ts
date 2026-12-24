// Texts that two programs could read in two ways are no commands (D77).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseStrict } from "../../src/server/strictJson.js";

const parse = (text: string) => parseStrict(new TextEncoder().encode(text));

describe("strict JSON", () => {
  it("takes every value as JSON.parse does, however it is written (property)", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.constantFrom(0, 1, "\t"), (value, space) => {
        const text = JSON.stringify(value, null, space);
        expect(parse(text)).toEqual({ ok: true, value: JSON.parse(text) });
      }),
    );
  });

  it("refuses a field that is there twice, on any level and in any spelling", () => {
    for (const text of ['{"qty":1,"qty":77}', '{"qty":1,"q\\u0074y":77}', '{"a":{"b":1,"b":1}}', '[{"a":1},{"b":1,"b":2}]', '{"__proto__":1,"__proto__":2}', '{"":1,"":1}']) {
      expect(parse(text), text).toEqual({ ok: false, error: "a field is there twice" });
    }
    for (const text of ['{"a":"\\"b\\":1"}', '{"a":"b\\\\","c":1}', '{"a":1,"b":{"a":1}}', '["a:","b"]', '{"a" : 1 , "b"\n:2}', '{"__proto__":{"type":"Cancel"}}', '"x"', "7", "[]", "{}"]) {
      expect(parse(text).ok, text).toBe(true);
    }
  });

  it("refuses bytes that are no UTF-8, a byte order mark, and everything that is not JSON", () => {
    const bytes = [[0x22, 0xff, 0x22], [0x22, 0xc0, 0xaf, 0x22], [0x22, 0xed, 0xa0, 0x80, 0x22], [0xef, 0xbb, 0xbf, 0x31], [0xff, 0xfe, 0x31, 0x00]];
    for (const b of bytes) expect(parseStrict(Uint8Array.from(b)), b.join(" ")).toEqual({ ok: false, error: "the body is not JSON" });
    for (const text of ["", " ", "{", "{'a':1}", '{"a":1,}', "01", "NaN", "1 2", "// x"]) expect(parse(text).ok, text).toBe(false);
  });

  it("does not run out of stack on a deep text", () => {
    expect(parse("[".repeat(100_000) + "]".repeat(100_000)).ok).toBeTypeOf("boolean");
  });
});
