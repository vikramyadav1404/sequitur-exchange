// WHO SOMEBODY IS (D58, D75, D91, D95). Whoever takes a name first gets a token for it, and the token proves the name from then on. If he sets a password,
// too, he can get another token with it, on any computer. The server keeps no list of tokens: a token says itself what it is good for, and an HMAC
// proves that this server has made it. It holds
//   - the name,
//   - the pseudonym, which stands in the log in place of the name, for example T-7K2M9QX4. It is drawn when somebody takes a name. Everybody can
//     read the log, so the name is not in it: it is only in the trader's own token and in the file `names.key`. Whoever had his name before D91
//     has no pseudonym. His name is in the log already, and it stays what he trades under;
//   - the claim: a random number that is drawn when somebody takes the name. Only tokens of the present claim are good, so a new
//     claim makes all older tokens worthless, wherever they are;
//   - when it was made. It is good for requests for TOKEN_MS, and for getting a new one for RETURN_MS.
//
// The file `names.key` has the key of the market directory in its first line, and then one line for every claim that has to outlive
// this process. That is the case as soon as there is a command of this name in the log (`keep`). A name without one is free again
// after a restart, and so are the names that nobody has used for a while (src/server/market.ts). Another kind of line says who wants his orders
// cancelled when he is gone (src/server/absent.ts, D94). The record of a password (src/server/passwords.ts) is in the line of the claim: a new password is
// a new claim, and one line can't be there by half.

import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { participantId, type ParticipantId } from "../domain/types.js";
import { joinPath, type FileSystem } from "../storage/fs.js";
import { isTime } from "./absent.js";
import { isRecord } from "./passwords.js";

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

/**
 * A new key, in place of the old one: every token of this market is worthless then. Whose pseudonym is whose is kept, because nothing else
 * says it.
 */
export function newKey(fs: FileSystem, dir: string, make: () => string): string {
  const key = make();
  const lines = (fs.read(joinPath(dir, KEY_NAME)) ?? "").split("\n").slice(1);
  replaceNames(fs, dir, [key, ...lines.filter((line) => claimIn(line)?.pseudonym !== undefined || claimIn(line)?.password !== undefined || timerIn(line) !== undefined)].join("\n"));
  return key;
}

/** The claim that a line of the file is about; undefined if it is another line, or one that a power cut has cut short. */
function claimIn(line: string): Claim | undefined {
  const { name, claim, pseudonym, password } = fieldsOf(line);
  if (typeof name !== "string" || typeof claim !== "number") return undefined;
  return { name: name as ParticipantId, pseudonym: typeof pseudonym === "string" ? (pseudonym as ParticipantId) : undefined, number: claim, kept: true, password: isRecord(password) ? password : undefined };
}
/** How long somebody may be gone, in seconds; 0: as long as he wants. A line of its own, so that it can't bring back an older claim. */
function timerIn(line: string): { readonly name: string; readonly seconds: number } | undefined {
  const { name, cancelAfter } = fieldsOf(line);
  return typeof name === "string" && isTime(cancelAfter) ? { name, seconds: cancelAfter } : undefined;
}
function fieldsOf(line: string): { readonly [field: string]: unknown } {
  try {
    return Object(JSON.parse(line)) as { [field: string]: unknown };
  } catch {
    return {};
  }
}
/** The line for a claim. */
const lineOf = ({ name, number, pseudonym, password }: Claim): string =>
  JSON.stringify({ name, claim: number, ...(pseudonym === undefined ? {} : { pseudonym }), ...(password === undefined ? {} : { password }) });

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

type Claim = {
  readonly name: ParticipantId;
  /** What stands in the log. Undefined for whoever had his name before D91: then it is the name. */
  readonly pseudonym: ParticipantId | undefined;
  readonly number: number;
  readonly kept: boolean;
  /** The record of his password; undefined if he has none, and then only a token proves the name (D95). */
  readonly password: string | undefined;
};
/** What a token says, if this server has made it. Tokens of versions before D91 have no pseudonym, and before D75 no claim (0) and no date. */
type Said = { readonly name: ParticipantId; readonly pseudonym: ParticipantId | undefined; readonly claim: number; readonly made: number | undefined };

/** Letters and digits that nobody takes for each other when he reads one out: no I, L, O and U. */
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 8; // and src/server/protocol.ts knows it, too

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
  /** From a pseudonym to the name in lower case. */
  private readonly hidden = new Map<string, string>();
  /** After how many seconds the orders of somebody are cancelled when he is gone (D94), by the name in lower case. Whoever has not asked is not in it. */
  private readonly cancelAfter = new Map<string, number>();
  private armed: ReadonlyMap<ParticipantId, number> | undefined;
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
      if (names.find(name) !== undefined) continue;
      names.put({ name, pseudonym: undefined, number: 0, kept: true, password: undefined }); // from a version without claims
      isOld = true;
    }
    if (isOld && names.oldUntil === 0) names.save(JSON.stringify({ oldTokensUntil: (names.oldUntil = now() + OLD_TOKENS_MS) }));
    return names;
  }

  /** A line of the file. The last one can be cut short by a power cut; then no command of this name has got into the log. */
  private take(line: string): void {
    const claim = claimIn(line);
    if (claim !== undefined) this.put(claim);
    const timer = timerIn(line);
    if (timer !== undefined) this.setTimer(timer.name.toLowerCase(), timer.seconds);
    const { oldTokensUntil } = fieldsOf(line);
    if (typeof oldTokensUntil === "number") this.oldUntil = oldTokensUntil;
  }

  // A trader is named here by what stands in the log for him, or by his name.

  private find(who: string): Claim | undefined {
    const key = who.toLowerCase();
    return this.claims.get(this.hidden.get(key) ?? key);
  }
  private put(claim: Claim): void {
    const key = claim.name.toLowerCase();
    if (this.claims.get(key)?.pseudonym !== claim.pseudonym) this.setTimer(key, 0); // somebody else has not asked for it
    this.drop(key);
    this.claims.set(key, claim);
    if (claim.pseudonym !== undefined) this.hidden.set(claim.pseudonym.toLowerCase(), key);
  }
  private drop(name: string): void {
    const pseudonym = this.claims.get(name)?.pseudonym;
    if (pseudonym !== undefined) this.hidden.delete(pseudonym.toLowerCase());
    this.claims.delete(name);
  }

  private setTimer(name: string, seconds: number): void {
    if (seconds === 0) this.cancelAfter.delete(name);
    else this.cancelAfter.set(name, seconds);
    this.armed = undefined;
  }
  /** Whoever has asked for the timer, and his seconds. */
  timers(): ReadonlyMap<ParticipantId, number> {
    this.armed ??= new Map([...this.cancelAfter].map(([name, seconds]) => [this.inLog(name) ?? (name as ParticipantId), seconds]));
    return this.armed;
  }
  /** 0: the timer of this trader is off. His claim is written with it, because after a restart nobody could say whose timer it is. */
  setCancelAfter(who: ParticipantId, seconds: number): void {
    this.keep(who);
    this.accept(this.lineToCancelAfter(who, seconds));
  }
  /** What that would write. For a cluster, behind `lineToKeep`. */
  lineToCancelAfter(who: ParticipantId, seconds: number): string {
    return JSON.stringify({ name: this.nameOf(who), cancelAfter: seconds });
  }

  /** What stands in the log for him; undefined if nobody is known under this name or pseudonym. */
  inLog(who: string): ParticipantId | undefined {
    const claim = this.find(who);
    return claim?.pseudonym ?? claim?.name;
  }
  /** The name that he has taken. Whoever has no pseudonym is in the log with his name. */
  nameOf(who: ParticipantId): ParticipantId {
    return this.find(who)?.name ?? who;
  }
  /** Is this the name of somebody who has a pseudonym? Then it must not get into the log. */
  isHidden(who: string): boolean {
    return this.claims.get(who.toLowerCase())?.pseudonym !== undefined;
  }
  /** Everybody who has a pseudonym. This is only for the operator. */
  pseudonyms(): { readonly participant: ParticipantId; readonly name: ParticipantId }[] {
    return [...this.claims.values()].flatMap(({ name, pseudonym }) => (pseudonym === undefined ? [] : [{ participant: pseudonym, name }]));
  }

  /** Somebody takes this name now, and gets a new pseudonym. Tokens of an earlier claim are worthless from here on. */
  claim(name: ParticipantId): void {
    const kept = this.find(name)?.kept === true;
    let pseudonym: ParticipantId;
    do pseudonym = this.draw();
    while (this.find(pseudonym) !== undefined);
    this.set({ name, pseudonym, number: this.newNumber(), kept, password: undefined });
  }
  private draw(): ParticipantId {
    let n = this.random(LETTERS.length ** LENGTH);
    let text = "";
    for (let i = 0; i < LENGTH; i++) {
      text += LETTERS[n % LETTERS.length] as string;
      n = Math.floor(n / LETTERS.length);
    }
    return `T-${text}` as ParticipantId;
  }
  private newNumber(): number {
    return this.random(2 ** 48 - 1);
  }
  /** The claim of this trader. If there is none, he is in the log with his name, like everybody before D91. */
  private claimOf(who: ParticipantId): Claim {
    return this.find(who) ?? { name: who, pseudonym: undefined, number: this.newNumber(), kept: false, password: undefined };
  }

  /** Before the first command of this trader gets into the log: from then on the name is his for good, also after a restart. */
  keep(who: ParticipantId): void {
    const claim = this.claimOf(who);
    if (!claim.kept) this.set({ ...claim, kept: true });
  }

  /** What `keep` would write for him; undefined if it is there already. For a cluster, where all machines have to write it (D85). */
  lineToKeep(who: ParticipantId): string | undefined {
    const claim = this.claimOf(who);
    return claim.kept ? undefined : lineOf(claim);
  }
  /** What `revoke` would write. */
  lineToRevoke(who: ParticipantId, password?: string | null): string {
    return lineOf(this.next(who, password));
  }
  /** Such a line, once it is certain that every machine will have it. */
  accept(line: string): void {
    this.save(line);
    this.take(line);
  }

  /**
   * Make every token of this trader worthless, also after a restart. He keeps the password that he has, unless there is another one in the call, or
   * `null` for none: then the only way in is the next token that is made for him.
   */
  revoke(who: ParticipantId, password?: string | null): void {
    this.set(this.next(who, password));
  }
  private next(who: ParticipantId, password: string | null | undefined): Claim {
    const claim = this.claimOf(who);
    return { ...claim, number: this.newNumber(), kept: true, password: password === undefined ? claim.password : (password ?? undefined) };
  }

  /** The record of the password that belongs to this name. A pseudonym is no name here: everybody can read it. */
  passwordOf(name: string): string | undefined {
    return this.claims.get(name.toLowerCase())?.password;
  }
  /** The names that have one, in lower case. */
  withPassword(): string[] {
    return [...this.claims].flatMap(([name, c]) => (c.password === undefined ? [] : [name]));
  }

  private set(claim: Claim): void {
    if (claim.kept) this.save(lineOf(claim));
    this.put(claim);
  }

  /** The names whose claims are in the file, in lower case. */
  kept(): string[] {
    return [...this.claims].flatMap(([name, c]) => (c.kept ? [name] : []));
  }

  /** Nobody has this name (in lower case) any more. */
  forget(name: string): void {
    if (this.claims.get(name)?.kept !== true) this.drop(name);
  }

  /** A new token of the present claim. */
  token(who: ParticipantId): string {
    if (this.find(who) === undefined) this.claim(who);
    const { name, pseudonym, number } = this.find(who) as Claim;
    const text = [Buffer.from(name).toString("base64url"), ...(pseudonym === undefined ? [] : [pseudonym]), number.toString(36), this.now().toString(36)].join(".");
    return `${text}.${this.proof(text)}`;
  }

  /** Whose token this is, as he is in the log; undefined if this server did not make it, if it is too old, or if somebody else has the name now. */
  owner(token: string, ms = TOKEN_MS): ParticipantId | undefined {
    const said = this.read(token);
    if (said === undefined) return undefined;
    const age = said.made === undefined ? undefined : this.now() - said.made;
    if (age === undefined ? this.now() >= this.oldUntil : age >= ms || age < -CLOCK_ERROR_MS) return undefined;
    const claim = this.claims.get(said.name.toLowerCase());
    // From a version before D91. It is good for a name that is in the log, or can be there at any moment. Whoever has never sent a command takes
    // his name again, and gets a pseudonym with it.
    if (said.pseudonym === undefined) return claim?.number === said.claim ? said.name : undefined;
    // After a restart nothing is known about a name without a command in the log. The first token that comes brings its claim back.
    if (claim === undefined) {
      if (this.find(said.pseudonym) !== undefined) return undefined; // a name that somebody else got in the meantime has another one
      this.put({ name: said.name, pseudonym: said.pseudonym, number: said.claim, kept: false, password: undefined });
    } else if (claim.number !== said.claim) return undefined;
    return said.pseudonym;
  }

  private read(token: string): Said | undefined {
    const parts = token.split(".");
    const name = participantId(Buffer.from(parts[0] as string, "base64url").toString("utf8"));
    if (!name.ok) return undefined;
    const encoded = Buffer.from(name.value).toString("base64url"); // the same name can be written in more than one way
    if (parts.length === 2) return same(token, `${encoded}.${this.oldProof(name.value)}`) ? { name: name.value, pseudonym: undefined, claim: 0, made: undefined } : undefined;
    if ((parts.length !== 4 && parts.length !== 5) || parts[0] !== encoded) return undefined;
    const [claim, made, proof] = parts.slice(-3) as [string, string, string];
    if (!same(proof, this.proof(parts.slice(0, -1).join(".")))) return undefined;
    return { name: name.value, pseudonym: parts.length === 5 ? (parts[1] as ParticipantId) : undefined, claim: parseInt(claim, 36), made: parseInt(made, 36) };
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
