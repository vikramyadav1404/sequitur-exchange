// WHO SOMEBODY IS (D58): there are no passwords. Whoever takes a name first gets a token for it, and the token proves
// the name from then on. A token is the name and an HMAC of it, so the server keeps no list of tokens and they are still
// good after a restart. The key is made once per market directory and never leaves it.

import { createHmac, timingSafeEqual } from "node:crypto";
import { participantId, type ParticipantId } from "../domain/types.js";
import { joinPath, type FileSystem } from "../storage/fs.js";

export const KEY_NAME = "names.key";

/** The key of a market directory. `make` is called when there is none yet. */
export function loadKey(fs: FileSystem, dir: string, make: () => string): string {
  const path = joinPath(dir, KEY_NAME);
  const found = fs.read(path);
  if (found !== undefined) return found;
  const key = make();
  const part = `${path}.part`; // renamed when it is complete, so a power cut can't leave half a key
  fs.create(part);
  fs.append(part, key);
  fs.fsync(part);
  fs.rename(part, path);
  fs.fsyncDir(dir);
  return key;
}

/** Compare two secrets without telling by the time it takes how much of them is equal. */
export function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class Names {
  constructor(private readonly key: string) {}

  token(name: ParticipantId): string {
    return `${Buffer.from(name).toString("base64url")}.${createHmac("sha256", this.key).update(name).digest("base64url")}`;
  }

  /** Whose token this is; undefined if this server did not make it. */
  owner(token: string): ParticipantId | undefined {
    const name = participantId(Buffer.from(token.split(".")[0] as string, "base64url").toString("utf8"));
    return name.ok && same(token, this.token(name.value)) ? name.value : undefined;
  }
}
