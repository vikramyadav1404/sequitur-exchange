// CRC-32 (IEEE 802.3, the zlib/PNG one) of a string's UTF-8 bytes, as 8 lowercase hex digits (D38).
// Pure and table-driven. Check value: crc32("123456789") === "cbf43926".

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(text: string): string {
  let c = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) return hex(crcOfBytes(new TextEncoder().encode(text))); // not in a good record, they are ASCII
    c = (TABLE[(c ^ code) & 0xff] as number) ^ (c >>> 8);
  }
  return hex(~c);
}

/** The same checksum as a number, of bytes that may come piece by piece: `before` is the one of all pieces before this one. */
export function crcOfBytes(bytes: Uint8Array, before = 0): number {
  let c = ~before;
  for (let i = 0; i < bytes.length; i++) c = (TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return ~c >>> 0;
}

const hex = (crc: number): string => (crc >>> 0).toString(16).padStart(8, "0");
