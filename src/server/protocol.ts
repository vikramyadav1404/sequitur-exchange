// WHAT THE SERVER AND ITS CLIENTS SAY TO EACH OTHER (D58). Types and one small function, shared by the server, the web
// app and the tests. The calls themselves are listed in src/server/http.ts.

import type { Output, PhaseName } from "../domain/types.js";
import type { Checkpoint } from "../replay/replay.js";

/** Events that a client does not have yet: lines of the log, exactly as they are in the file (format v3). */
export type LogReply = {
  readonly lines: readonly string[];
  readonly last: number; // seq of the last event that the server has
  readonly check?: Checkpoint; // the server's state hash after one of these events
  readonly online: number; // traders who are connected
  /** Only if the trader who asks has his timer on (D94), so that every window of his knows it. */
  readonly cancelAfter?: number;
};

/**
 * `seq` is the place that the command has in the log; the engine's answer to it is computed from the lines. If the same
 * command came before with the same ref, it is the place of the first one (D59). For a mass cancel, a halt or a resume `answer` has the
 * engine's outputs as well (D88), so that a script knows them, too. If such a command comes again it is missing when the server does not know them any more.
 */
export type OrderReply = LogReply & { readonly seq: number; readonly answer?: readonly Output[] };

/** `participant` is what stands in the log for him, and `name` what he has called himself (D91). */
export type JoinReply = { readonly participant: string; readonly name: string; readonly token: string; readonly hasPassword?: true };
/** Who gets a new name: everybody who comes, everybody who sets a password for it, or only whom the operator gives one (D95). */
export const NEW_NAMES = ["open", "password", "operator"] as const;
export type NewNames = (typeof NEW_NAMES)[number];
/** The end of the server's answer to somebody without a token who wants a name with a password. */
export const HAS_PASSWORD = "has a password: sign in with it";
/** Does this look like a pseudonym? Nobody can take such a name: it could be the pseudonym of somebody else. */
export const looksLikePseudonym = (name: string): boolean => /^T-[0-9A-Z]{8}$/i.test(name);
/** Only for the operator: whose pseudonym is whose. */
export type NamesReply = { readonly traders: readonly { readonly participant: string; readonly name: string }[] };
/** After so many seconds without a sign of life his orders are cancelled (D94); 0: never. */
export type AliveReply = { readonly cancelAfter: number };
/** A trade as everybody may see it: when, at which price, how many, and who has come to whom. In the closing auction nobody has. */
export type PublicTrade = { readonly ts: number; readonly price: number; readonly qty: number; readonly side: "Buy" | "Sell" | "Auction" };
/**
 * All that somebody without a name gets to know about the market (D96). `at` says which one of these it is, and nothing else: ask again with it, and the answer comes
 * when there is another one. `bids` and `asks`: a price and all lots there, the best price first, and only the first ones. `trades`: the last ones since the server
 * was started. `auction`, only while there is one: at which price it would trade now, and how much.
 */
export type PublicData = {
  readonly at: string;
  readonly phase: PhaseName;
  readonly halted: boolean;
  readonly lastPrice: number | null;
  readonly bids: readonly (readonly [number, number])[];
  readonly asks: readonly (readonly [number, number])[];
  readonly auction?: { readonly price: number | null; readonly volume: number };
  readonly trades: readonly PublicTrade[];
};
export type StatusReply = {
  readonly market: "sequitur";
  readonly last: number;
  readonly online: number;
  readonly phase: PhaseName;
  readonly halted: number | null; // the event that has halted the market (D88)
  /** `passwords`: may whoever asks this send one? Not over a line that others can listen to. */
  readonly accounts: { readonly newNames: NewNames; readonly passwords: boolean };
  readonly cluster?: ClusterStatus;
};
/** One machine of three (D83): which one, what it does, and who leads as far as it knows. */
export type ClusterStatus = { readonly machine: number; readonly role: string; readonly leader: number | null; readonly term: number };

/** What a program that watches the machine wants to know (D93). */
export type ClusterFigures = {
  readonly role: "leader" | "follower" | "joining" | "unsure" | "quarantined";
  readonly leader: number | undefined;
  readonly term: number;
  readonly entries: number;
  readonly confirmed: number;
  /** Only the leader knows how far the others are. */
  readonly behind: readonly { readonly machine: number; readonly entries: number }[];
  readonly waiting: number;
};

/** Why something was refused. */
export type Why = "bad request" | "not signed in" | "not allowed" | "disabled" | "taken" | "used" | "unknown order" | "too fast" | "full" | "other log" | "damaged" | "stopped" | "no leader" | "not confirmed";
export type Problem = { readonly why: Why; readonly error: string };

/** The last event that a client has. The checksum tells the server if it is really an event of this log. */
export type Cursor = { readonly after: number; readonly crc: string };
export const START: Cursor = { after: 0, crc: "" };

/** The checksum at the end of a v3 line: {...,"crc":"cbf43926"} */
export const crcOf = (line: string): string => line.slice(-10, -2);
