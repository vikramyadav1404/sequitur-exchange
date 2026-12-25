// HOW A PAGE KEEPS ITS NAME (D75). The server's tokens are good for requests for an hour, and for getting a new one for 30 days. So the page
// asks for a new one in time, and whenever the server does not take the old one any more. This part has no fetch and no
// localStorage in it, so it can be tested without a browser.

import { err, ok, type ParticipantId, type Result } from "../domain/types.js";
import type { JoinReply, Problem } from "./protocol.js";

/** Where the browser keeps the tokens. All tabs share it. Reading gives undefined if there is none, or if it may not keep anything. */
export type TokenStore = { read(name: string): string | undefined; write(name: string, token: string): void };
/** POST to the server, with the token in the header if there is one. Throws if there is no answer. */
export type Ask = (path: "api/join" | "api/revoke" | "api/password", body: object, token?: string) => Promise<JoinReply | Problem>;
export type MembershipOptions = { readonly ask: Ask; readonly store: TokenStore; readonly now: () => number; readonly sleep: (ms: number) => Promise<void> };

const RENEW_AFTER_MS = 45 * 60_000;
/** Another tab may have a new token that it has not stored yet. */
const OTHER_TAB_MS = 1_000;

export class Membership {
  private since: number;
  /** One question after the other: an answer to an old one must not take the place of a newer token. */
  private line: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly name: string,
    /** What stands in the log for us (D91). */
    readonly participant: ParticipantId,
    private token: string,
    /** Can we come back with a password, on any computer (D95)? Without one only the tokens in this browser prove the name. */
    public hasPassword: boolean,
    private readonly o: MembershipOptions,
  ) {
    this.since = o.now();
  }

  /** Take a name, or come back to one. The error is the server's reason, for example that somebody else has it. */
  static async join(name: string, o: MembershipOptions): Promise<Result<Membership>> {
    const token = o.store.read(name);
    const r = await o.ask("api/join", token === undefined ? { name } : { name, token });
    if ("error" in r) return err(r.error);
    o.store.write(name, r.token);
    return ok(new Membership(name, r.participant as ParticipantId, r.token, r.hasPassword === true, o));
  }

  current(): string {
    return this.token;
  }

  /** Before a request: is it time for a new token? */
  async renewInTime(): Promise<void> {
    if (this.o.now() - this.since > RENEW_AFTER_MS) await this.renew(this.token);
  }

  /**
   * The server has not taken `used`. Get a new token; false if it does not give us one, because somebody else has the name now, or has signed
   * us out. Throws if it can't be said, because there was no answer or the server has too much to do.
   */
  renew(used: string): Promise<boolean> {
    return this.inLine(async () => {
      if (this.token !== used) return true; // another request was faster
      const mine = this.o.store.read(this.name) ?? used;
      if (await this.comeBack(mine)) return true;
      await this.o.sleep(OTHER_TAB_MS);
      const other = this.o.store.read(this.name) ?? used;
      return other !== mine && (await this.comeBack(other));
    });
  }

  /**
   * Send a command, with a new token if the old one is not taken any more. Throws if there is none: that is no answer to the command, because an
   * earlier copy of it may have come while the token was still good (D60).
   */
  async send<T extends { readonly status: number }>(request: (token: string) => Promise<T>): Promise<T> {
    const token = this.token;
    const first = await request(token);
    if (first.status !== 401) return first;
    const again = (await this.renew(token)) ? await request(this.token) : first;
    if (again.status === 401) throw new Error("this name is signed out");
    return again;
  }

  /** Make every other token of this name worthless, for example on a computer where we forgot to sign out. */
  signOutElsewhere(): Promise<Result<void>> {
    return this.inLine(async () => {
      const r = await this.o.ask("api/revoke", {}, this.token);
      if ("error" in r) return err(r.error);
      this.keep(r);
      return ok(undefined);
    });
  }

  /** Another password, or a first one. Every other browser with this name is signed out by it. */
  setPassword(now: string | undefined, next: string): Promise<Result<void>> {
    return this.inLine(async () => {
      const r = await this.o.ask("api/password", { ...(now === undefined ? {} : { password: now }), newPassword: next }, this.token);
      if ("error" in r) return err(r.error);
      this.keep(r);
      return ok(undefined);
    });
  }

  private async comeBack(token: string): Promise<boolean> {
    const r = await this.o.ask("api/join", { name: this.name, token });
    if ("error" in r) {
      if (r.why === "taken" || r.why === "not allowed") return false;
      throw new Error(r.error);
    }
    this.keep(r);
    // The name was free, and it is ours again. But in the log we are somebody else now, so this page has to begin anew.
    return r.participant === this.participant;
  }

  private keep(r: JoinReply): void {
    this.token = r.token;
    this.hasPassword = r.hasPassword === true;
    this.since = this.o.now();
    this.o.store.write(this.name, r.token);
  }

  private inLine<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.line.then(work);
    this.line = mine.catch(() => {});
    return mine;
  }
}
