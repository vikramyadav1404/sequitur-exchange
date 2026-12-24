// CRC-32 (IEEE 802.3, the zlib/PNG one) of a string's UTF-8 bytes, as 8 lowercase hex digits (D38).
// Pure and table-driven. Check value: crc32("123456789") === "cbf43926".
//
// Every byte of a log goes through here at every start, so four bytes are taken at once ("slicing by 4", D78): the three more tables
// say what a byte does that is followed by one, two or three others.

const TABLES = (() => {
  const t = new Uint32Array(4 * 256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  for (let i = 256; i < t.length; i++) {
    const c = t[i - 256] as number;
    t[i] = (t[c & 0xff] as number) ^ (c >>> 8);
  }
  return t;
})();

export const crc32 = (text: string): string => hexOf(crcOfText(text));

/** The same as a number. */
export function crcOfText(text: string): number {
  let c = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) return crcOfBytes(new TextEncoder().encode(text)); // not in a good record, they are ASCII
    c = (TABLES[(c ^ code) & 0xff] as number) ^ (c >>> 8);
  }
  return ~c >>> 0;
}

/** The same checksum of bytes `from` to `to`, which may come piece by piece: `before` is the one of all pieces before this one. */
export function crcOfBytes(bytes: Uint8Array, before = 0, from = 0, to = bytes.length): number {
  let c = ~before;
  let i = from;
  for (; i + 3 < to; i += 4) {
    c ^= (bytes[i] as number) | ((bytes[i + 1] as number) << 8) | ((bytes[i + 2] as number) << 16) | ((bytes[i + 3] as number) << 24);
    c = (TABLES[768 + (c & 0xff)] as number) ^ (TABLES[512 + ((c >>> 8) & 0xff)] as number) ^ (TABLES[256 + ((c >>> 16) & 0xff)] as number) ^ (TABLES[c >>> 24] as number);
  }
  for (; i < to; i++) c = (TABLES[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return ~c >>> 0;
}

/** The code of a hexadecimal digit, as in the text of a checksum. */
export const hexDigit = (n: number): number => (n < 10 ? 48 + n : 87 + n);

/** The checksum of the texts of two checksums, one after the other, without making these texts. */
export function crcOfTwo(a: number, b: number): number {
  let c = 0xffffffff;
  for (let shift = 28; shift >= 0; shift -= 4) c = (TABLES[(c ^ hexDigit((a >>> shift) & 15)) & 0xff] as number) ^ (c >>> 8);
  for (let shift = 28; shift >= 0; shift -= 4) c = (TABLES[(c ^ hexDigit((b >>> shift) & 15)) & 0xff] as number) ^ (c >>> 8);
  return ~c >>> 0;
}

export const hexOf = (crc: number): string => (crc >>> 0).toString(16).padStart(8, "0");
