// PASSWORDS (D95). What the server keeps is never the password but a record of it: a random salt, and what scrypt makes of both. Whoever gets hold of the
// file with the records has to try one password after the other, and each try costs him as much time and memory as it costs the server.
//
// scrypt and not Argon2id, because every version of Node that this program runs on has it: three machines with different versions have to read the
// same records. The setting is one of those that OWASP names. It stands in each record, so it can be raised later, and older records still work.
// Nothing here knows a name's owner, a request or a file; and no error and no record has a password in it.

import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

/** NIST SP 800-63B-4: 15 characters if nothing else proves who somebody is, any characters, and no rules which ones there have to be. */
export const LEAST_CHARACTERS = 15;
export const MOST_CHARACTERS = 128;

type Cost = { readonly ln: number; readonly r: number; readonly p: number };
const COST: Cost = { ln: 15, r: 8, p: 3 }; // 32 MiB
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const RECORD = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/;

const inThread = promisify<string, Buffer, number, object, Buffer>(scrypt);
/** The same text can be written in more than one way: an "e" with an accent is one character or two. */
const plain = (password: string): string => password.normalize("NFC");
const hash = (password: string, salt: Buffer, { ln, r, p }: Cost): Promise<Buffer> => inThread(plain(password), salt, HASH_BYTES, { N: 2 ** ln, r, p, maxmem: 2 * 128 * 2 ** ln * r });
const text = (b: Buffer): string => b.toString("base64").replace(/=+$/, "");

/** What is wrong with a new password; undefined if it can be taken. */
export function problemWith(password: unknown, name: string): string | undefined {
  if (typeof password !== "string") return "a password is a text";
  const p = plain(password);
  const length = [...p].length;
  if (length < LEAST_CHARACTERS) return `a password has at least ${LEAST_CHARACTERS} characters. A few words that only you would put together are easy to remember and hard to guess`;
  if (length > MOST_CHARACTERS) return `a password has at most ${MOST_CHARACTERS} characters`;
  return isEasy(p.toLowerCase(), name.toLowerCase()) ? "this password is one of the first that somebody would try. Take a few words that only you would put together" : undefined;
}

const ROWS = ["0123456789", "abcdefghijklmnopqrstuvwxyz", "qwertyuiopasdfghjklzxcvbnm"].flatMap((row) => [row, [...row].reverse().join("")]).map((row) => row.repeat(12));
/**
 * Without the words that everybody would try, too little is left of it, or something that follows from a short piece: the piece again and again, or a row of
 * the digits, the alphabet or the keyboard. This is no list of passwords that were stolen somewhere: that would be a large file, or a question to a stranger.
 */
function isEasy(password: string, name: string): boolean {
  const rest = [name, "sequitur", "password"].reduce((left, word) => left.replaceAll(word, ""), password).replace(/[\s_.-]/g, "");
  return rest.length < 8 || new Set(rest).size < 5 || /^(.{1,12}?)\1+$/.test(rest) || ROWS.some((row) => row.includes(rest));
}

export async function recordOf(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  return `$scrypt$ln=${COST.ln},r=${COST.r},p=${COST.p}$${text(salt)}$${text(await hash(password, salt, COST))}`;
}

export const isRecord = (x: unknown): x is string => typeof x === "string" && RECORD.test(x);

/** Without a record, and with one that makes no sense, it takes as long as always, and the answer is no: so the time does not say who has a password. */
export async function matches(password: string, record: string | undefined): Promise<boolean> {
  const [, ln, r, p, salt, wanted] = RECORD.exec(record ?? "") ?? [];
  const cost = ln === undefined ? COST : { ln: Number(ln), r: Number(r), p: Number(p) };
  const is = await hash(password, Buffer.from(salt ?? "", "base64"), cost);
  return wanted !== undefined && timingSafeEqual(is, Buffer.from(wanted, "base64"));
}
