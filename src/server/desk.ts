// WHERE COMMANDS GO (D84). The HTTP server asks a desk, and does not know if there is one machine behind it or three. With one machine the market
// itself is the desk, and the answer comes at once. In a cluster the leader's desk is src/cluster/leaderDesk.ts.

import type { ParticipantId } from "../domain/types.js";
import type { Answer, Market } from "./market.js";
import type { JoinReply } from "./protocol.js";

export interface Desk {
  /** The place of the command in the log. The command is confirmed then: it can't get lost any more, as far as this server promises that. */
  submit(who: ParticipantId, body: unknown, operator: boolean): Promise<Answer<number>>;
  join(name: unknown, token: unknown): Promise<Answer<JoinReply>>;
  revoke(who: ParticipantId): Promise<Answer<JoinReply>>;
}

export const deskOf = (market: Market): Desk => ({
  submit: async (who, body, operator) => market.submit(who, body, operator),
  join: async (name, token) => market.join(name, token),
  revoke: async (who) => market.revoke(who),
});
