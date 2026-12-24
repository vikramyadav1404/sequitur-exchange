// WHO SOMEBODY IS (D58, D75): there are no passwords. Whoever takes a name first gets a token for it, and the token proves the name
// from then on. The server keeps no list of tokens: a token says itself what it is good for, and an HMAC proves that this server
// has made it. It holds
//   - the name,
//   - the claim: a random number that is drawn when somebody takes the name. Only tokens of the present claim are good, so a new
//     claim makes all older tokens worthless, wherever they are;
//   - when it was made. It is good for requests for TOKEN_MS, and for getting a new one for RETURN_MS.
//
// The file `names.key` has the key of the market directory in its first line, and then one line for every claim that has to outlive
// this process. That is the case as soon as there is a command of this name in the log (`keep`). A name without one is free again
// after a restart, and so are the names that nobody has used for a while (src/server/market.ts).

import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { participantId, type ParticipantId } from "../domain/types.js";
import { joinPath, type FileSystem } from "../storage/fs.js";

export const KEY_NAME = "names.key";
/** So long a token is good for requests. RFC 6750 recommends an hour or less for tokens in browsers. */
export const TOKEN_MS = 60 * 60_000;
/** So long after it was made it is still good for one thing: to get a new one. */
export const RETURN_MS = 30 * 24 * 60 * 60_000;
/** Tokens of the versions before D75 have no date. They are good for so long after the first start of this version. */
export const OLD_TOKENS_MS = 30 * 24 * 60 * 60_000;
/** A token can't be from the future, except for a clock that was set back a little. */
const CLOCK_ERROR_MS = 5 * 60_000;

/** The key of a market directory. `make` is called when there is none yet. */
export function loadKey(fs: FileSystem, dir: string, make: () => string): string {
  const path = joinPath(dir, KEY_NAME);
  const found = fs.read(path)?.split("\n")[0];
  if (found !== undefined) {
    if (found === "") throw new Error(`${path} has no key in its first line. Without it nobody can prove his name. Put a copy of the file back.`);
    return found;
  }
  return newKey(fs, dir, make);
}

/** A new key, in place of the old one with all of its claims: every token of this market is worthless then. */
export function newKey(fs: FileSystem, dir: string, make: () => string): string {
  const key = make();
  replaceNames(fs, dir, key);
  return key;
}

/** The whole file, from another machine of the same cluster (D85), or a new key. */
export function replaceNames(fs: FileSystem, dir: string, text: string): void {
  const path = joinPath(dir, KEY_NAME);
  const part = `${path}.part`; // renamed when it is complete, so a power cut can't leave half a key
  fs.create(part);
  fs.append(part, text);
  fs.fsync(part);
  fs.rename(part, path);
  fs.fsyncDir(dir);
}

/** Compare two secrets without telling by the time it takes how much of them is equal. */
export function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

type Claim = { readonly number: number; readonly kept: boolean };
/** What a token says, if this server has made it. Tokens of older versions have no claim (0) and no date. */
type Said = { readonly name: ParticipantId; readonly claim: number; readonly made: number | undefined };

export type NamesOptions = {
  readonly now?: () => number;
  /** A whole number from 1 up to, but not including, `below`. Nobody may be able to guess it; only a simulation brings its own. */
  readonly random?: (below: number) => number;
  /** Write a line behind the key, durably. */
  readonly save?: (line: string) => void;
};

export class Names {
  /** By the name in lower case, as names are taken. */
  private readonly claims = new Map<string, Claim>();
  private oldUntil = 0;
  private readonly now: () => number;
  private readonly random: (below: number) => number;
  private readonly save: (line: string) => void;

  constructor(
    private readonly key: string,
    { now = Date.now, save = () => {}, random = (below) => randomInt(1, below) }: NamesOptions = {},
  ) {
    this.random = random;
    this.now = now;
    this.save = save;
  }

  /** The names of a market directory. `used`: the ones with a command in the log. */
  static open(fs: FileSystem, dir: string, make: () => string, used: Iterable<ParticipantId>, now: () => number, random?: (below: number) => number): Names {
    const key = loadKey(fs, dir, make);
    const path = joinPath(dir, KEY_NAME);
    const names = new Names(key, {
      now,
      ...(random === undefined ? {} : { random }),
      save: (line) => {
        fs.append(path, `\n${line}`);
        fs.fsync(path);
      },
    });
    for (const line of (fs.read(path) ?? "").split("\n").slice(1)) names.take(line);
    let isOld = false;
    for (const name of used) {
      if (names.claims.has(name.toLowerCase())) continue;
      names.claims.set(name.toLowerCase(), { number: 0, kept: true }); // from a version without claims
      isOld = true;
    }
    if (isOld && names.oldUntil === 0) names.save(JSON.stringify({ oldTokensUntil: (names.oldUntil = now() + OLD_TOKENS_MS) }));
    return names;
  }

  /** A line of the file. The last one can be cut short by a power cut; then no command of this name has got into the log. */
  private take(line: string): void {
    let said: { name?: unknown; claim?: unknown; oldTokensUntil?: unknown };
    try {
      said = Object(JSON.parse(line)) as typeof said;
    } catch {
      return;
    }
    if (typeof said.name === "string" && typeof said.claim === "number") this.claims.set(said.name.toLowerCase(), { number: said.claim, kept: true });
    if (typeof said.oldTokensUntil === "number") this.oldUntil = said.oldTokensUntil;
  }

  /** Somebody takes this name now. Tokens of an earlier claim are worthless from here on. */
  claim(name: ParticipantId): void {
    const kept = this.claims.get(name.toLowerCase())?.kept === true;
    this.set(name, this.random(2 ** 48 - 1), kept);
  }

  /** Before the first command of this name gets into the log: from then on the name is his for good, also after a restart. */
  keep(name: ParticipantId): void {
    const claim = this.claims.get(name.toLowerCase());
    if (claim?.kept === true) return;
    this.set(name, claim?.number ?? this.random(2 ** 48 - 1), true);
  }

  /** What `keep` would write for this name; undefined if it is there already. For a cluster, where all machines have to write it (D85). */
  lineToKeep(name: ParticipantId): string | undefined {
    const claim = this.claims.get(name.toLowerCase());
    return claim?.kept === true ? undefined : JSON.stringify({ name, claim: claim?.number ?? this.random(2 ** 48 - 1) });
  }
  /** What `revoke` would write. */
  lineToRevoke(name: ParticipantId): string {
    return JSON.stringify({ name, claim: this.random(2 ** 48 - 1) });
  }
  /** Such a line, once it is certain that every machine will have it. */
  accept(line: string): void {
    this.save(line);
    this.take(line);
  }

  /** Make every token of this name worthless, also after a restart. */
  revoke(name: ParticipantId): void {
    this.set(name, this.random(2 ** 48 - 1), true);
  }

  private set(name: ParticipantId, number: number, kept: boolean): void {
    if (kept) this.save(JSON.stringify({ name, claim: number }));
    this.claims.set(name.toLowerCase(), { number, kept });
  }

  /** The names whose claims are in the file, in lower case. */
  kept(): string[] {
    return [...this.claims].flatMap(([name, c]) => (c.kept ? [name] : []));
  }

  /** Nobody has this name (in lower case) any more. */
  forget(name: string): void {
    if (this.claims.get(name)?.kept !== true) this.claims.delete(name);
  }

  /** A new token of the present claim. */
  token(name: ParticipantId): string {
    if (!this.claims.has(name.toLowerCase())) this.claim(name);
    const { number } = this.claims.get(name.toLowerCase()) as Claim;
    const text = `${Buffer.from(name).toString("base64url")}.${number.toString(36)}.${this.now().toString(36)}`;
    return `${text}.${this.proof(text)}`;
  }

  /** Whose token this is; undefined if this server did not make it, if it is too old, or if somebody else has the name now. */
  owner(token: string, ms = TOKEN_MS): ParticipantId | undefined {
    const said = this.read(token);
    if (said === undefined) return undefined;
    const age = said.made === undefined ? undefined : this.now() - said.made;
    if (age === undefined ? this.now() >= this.oldUntil : age >= ms || age < -CLOCK_ERROR_MS) return undefined;
    const claim = this.claims.get(said.name.toLowerCase());
    // After a restart nothing is known about a name without a command in the log. The first token that comes brings its claim back.
    if (claim === undefined) this.claims.set(said.name.toLowerCase(), { number: said.claim, kept: false });
    else if (claim.number !== said.claim) return undefined;
    return said.name;
  }

  private read(token: string): Said | undefined {
    const parts = token.split(".");
    const name = participantId(Buffer.from(parts[0] as string, "base64url").toString("utf8"));
    if (!name.ok) return undefined;
    const encoded = Buffer.from(name.value).toString("base64url"); // the same name can be written in more than one way
    if (parts.length === 2) return same(token, `${encoded}.${this.oldProof(name.value)}`) ? { name: name.value, claim: 0, made: undefined } : undefined;
    const [, claim = "", made = "", proof = ""] = parts;
    if (parts.length !== 4 || !same(proof, this.proof(`${encoded}.${claim}.${made}`)) || parts[0] !== encoded) return undefined;
    return { name: name.value, claim: parseInt(claim, 36), made: parseInt(made, 36) };
  }

  /** The first line says what is signed. No name has a line break, so this is never the proof of a token of an older version. */
  private proof(text: string): string {
    return createHmac("sha256", this.key).update(`sequitur token 2\n${text}`).digest("base64url");
  }

  /** Before D75 a token was the name and an HMAC of it. */
  private oldProof(name: ParticipantId): string {
    return createHmac("sha256", this.key).update(name).digest("base64url");
  }
}
