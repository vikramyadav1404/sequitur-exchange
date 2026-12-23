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
    if (code > 0x7f) return ofBytes(new TextEncoder().encode(text)); // not in a good record, they are ASCII
    c = (TABLE[(c ^ code) & 0xff] as number) ^ (c >>> 8);
  }
  return hex(c);
}

function ofBytes(bytes: Uint8Array): string {
  let c = 0xffffffff;
  for (const b of bytes) c = (TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return hex(c);
}

const hex = (c: number): string => ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
