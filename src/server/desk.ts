// WHERE COMMANDS GO (D84). The HTTP server asks a desk, and does not know if there is one machine behind it or three. With one machine the market
// itself is the desk, and the answer comes at once. In a cluster the leader's desk is src/cluster/leaderDesk.ts.

import type { ParticipantId } from "../domain/types.js";
import type { Answer, Market } from "./market.js";
import type { AliveReply, JoinReply } from "./protocol.js";

/**
 * How it is known who sends this. In a cluster the leader looks at the token itself: it brings the claim to the name with it (D75), and a leader that
 * has not seen this trader before would otherwise make a new claim, and the trader's token would be worthless (B41).
 */
export type Proof = { readonly token: string | undefined; readonly operator: boolean };

export interface Desk {
  /** The place of the command in the log. The command is confirmed then: it can't get lost any more, as far as this server promises that. */
  submit(who: ParticipantId, body: unknown, proof: Proof): Promise<Answer<number>>;
  /** `mayBeNew` (usually true): may somebody without a good token take the name if nobody has it? */
  join(name: unknown, token: unknown, mayBeNew?: boolean): Promise<Answer<JoinReply>>;
  /** A new name with the record of a password (D95). A password itself never gets here. */
  register(name: unknown, password: string): Promise<Answer<JoinReply>>;
  /** Another password for `who`. All of his tokens are worthless then. */
  setPassword(who: ParticipantId, password: string, proof: Proof): Promise<Answer<JoinReply>>;
  /** Make all tokens of `who` worthless. If somebody else asks for it, his password as well: it is the operator, and whoever is out has to stay out. */
  revoke(who: ParticipantId, proof: Proof): Promise<Answer<JoinReply>>;
  /** From now on cancel the orders of `who` when nothing is heard from him for so many seconds; 0: no more (D94). */
  cancelAfter(who: ParticipantId, seconds: number, proof: Proof): Promise<Answer<AliveReply>>;
}

/** What becomes of the password when somebody with this token takes back all tokens of `who`: nothing, or it is gone. */
export const passwordAfter = (market: Market, who: ParticipantId, token: string | undefined): null | undefined => (market.isOf(who, token) ? undefined : null);

export const deskOf = (market: Market): Desk => ({
  submit: async (who, body, { operator }) => market.submit(who, body, operator),
  join: async (name, token, mayBeNew) => market.join(name, token, mayBeNew),
  register: async (name, password) => market.register(name, password),
  setPassword: async (who, password) => market.revoke(who, password),
  revoke: async (who, { token }) => market.revoke(who, passwordAfter(market, who, token)),
  cancelAfter: async (who, seconds) => market.setCancelAfter(who, seconds),
});
