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

export function deskOf(market: Market): Desk {
  const group = market.inGroups() ? new Group(market) : undefined;
  /** Whatever else a trader does keeps its place behind the commands that came before it: a token that was taken back must not write anything after that. */
  const after = <T>(work: () => T): T => (group?.write(), work());
  return {
    submit: async (who, body, { operator }) => group?.add(who, body, operator) ?? market.submit(who, body, operator),
    join: async (name, token, mayBeNew) => after(() => market.join(name, token, mayBeNew)),
    register: async (name, password) => after(() => market.register(name, password)),
    setPassword: async (who, password) => after(() => market.revoke(who, password)),
    revoke: async (who, { token }) => after(() => market.revoke(who, passwordAfter(market, who, token))),
    cancelAfter: async (who, seconds) => after(() => market.setCancelAfter(who, seconds)),
  };
}

/** At most so many commands share one fsync, so that nobody else has to wait long. */
export const MOST_TOGETHER = 1_000;

type Waiting = { readonly who: ParticipantId; readonly sent: unknown; readonly operator: boolean; readonly done: (a: Answer<number>) => void; readonly failed: (e: unknown) => void };

/**
 * Commands that wait for the disk together (D98). While one fsync runs, this process stands still and the next requests pile up. All that can be read
 * after it is written with the next one. A command that comes alone waits for nobody.
 */
class Group {
  private waiting: Waiting[] = [];
  private isDue = false;

  constructor(private readonly market: Market) {}

  add(who: ParticipantId, sent: unknown, operator: boolean): Promise<Answer<number>> {
    return new Promise((done, failed) => {
      this.waiting.push({ who, sent, operator, done, failed });
      this.plan();
    });
  }

  /** Write down what waits, and answer. */
  write(): void {
    while (this.waiting.length > 0) this.writeSome();
  }

  private plan(): void {
    if (this.isDue) return;
    this.isDue = true;
    setImmediate(() => {
      this.isDue = false;
      if (this.waiting.length > 0) this.writeSome();
      if (this.waiting.length > 0) this.plan();
    });
  }

  private writeSome(): void {
    const some = this.waiting.splice(0, MOST_TOGETHER);
    try {
      this.market.submitAll(some).forEach((a, i) => (a instanceof Error ? some[i]?.failed(a) : some[i]?.done(a)));
    } catch (e) {
      for (const w of some) w.failed(e); // the disk: nobody knows what is there, so nothing is confirmed
    }
  }
}
