// Browser stand-in for the one piece of node:crypto the engine uses:
// createHash("sha256").update(text).digest("hex").
// Same algorithm and same input bytes, so the hashes match the CLI exactly.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

class Sha256 {
  private readonly hash = sha256.create();
  update(data: string): this {
    this.hash.update(utf8ToBytes(data));
    return this;
  }
  digest(encoding: "hex"): string {
    if (encoding !== "hex") throw new Error(`unsupported digest encoding: ${encoding}`);
    return bytesToHex(this.hash.digest());
  }
}

export function createHash(algorithm: string): Sha256 {
  if (algorithm !== "sha256") throw new Error(`unsupported hash: ${algorithm}`);
  return new Sha256();
}
