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
  join(name: unknown, token: unknown): Promise<Answer<JoinReply>>;
  /** Make all tokens of `who` worthless. */
  revoke(who: ParticipantId, proof: Proof): Promise<Answer<JoinReply>>;
  /** From now on cancel the orders of `who` when nothing is heard from him for so many seconds; 0: no more (D94). */
  cancelAfter(who: ParticipantId, seconds: number, proof: Proof): Promise<Answer<AliveReply>>;
}

export const deskOf = (market: Market): Desk => ({
  submit: async (who, body, { operator }) => market.submit(who, body, operator),
  join: async (name, token) => market.join(name, token),
  revoke: async (who) => market.revoke(who),
  cancelAfter: async (who, seconds) => market.setCancelAfter(who, seconds),
});
