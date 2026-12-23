// The market of a server (npm run serve, D58), if this page comes from one. The page keeps a copy of the server's market:
// it asks for the log, line by line, and the same engine replays it here (src/server/replica.ts). So all views are the ones
// of the exchange in the tab, and the server's state hashes show that both are the same.

import type { EngineState } from "../../../src/engine/engine.js";
import { err, ok, type EngineCommand, type Result, type SequencedEvent } from "../../../src/domain/types.js";
import type { JoinReply, LogReply, OrderReply, Problem, StatusReply } from "../../../src/server/protocol.js";
import { Replica } from "../../../src/server/replica.js";
import { MarketView, type HistoryEntry } from "./session.js";

/** Is there a server behind this page? On a static site such as GitHub Pages there is none. */
export async function findServer(): Promise<boolean> {
  try {
    const res = await fetch("api/status", { signal: AbortSignal.timeout(4_000) });
    return res.ok && ((await res.json()) as Partial<StatusReply>).market === "sequitur";
  } catch {
    return false;
  }
}

// The token proves that a name is ours (src/server/names.ts). It stays in this browser, so the name can be used again.
const tokenKey = (name: string) => `sequitur.token.${name}`;
function stored(name: string): string | undefined {
  try {
    return localStorage.getItem(tokenKey(name)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Take a name on the server. The error is the server's reason, for example that somebody else has it. */
export async function join(name: string): Promise<Result<string>> {
  const token = stored(name);
  try {
    const res = await fetch("api/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(token === undefined ? { name } : { name, token }),
    });
    const r = (await res.json()) as JoinReply | Problem;
    if ("error" in r) return err(r.error);
    try {
      localStorage.setItem(tokenKey(name), r.token);
    } catch {
      // the name is ours until this page is closed
    }
    return ok(r.token);
  } catch {
    return err("the server can't be reached");
  }
}

/** The operator's link ends with #operator=<key>. The key goes out of the address bar at once and stays in this tab. */
export function operatorKey(): string | undefined {
  const KEY = "sequitur.operator";
  const fromLink = /^#operator=([\w-]+)$/.exec(location.hash)?.[1];
  try {
    if (fromLink === undefined) return sessionStorage.getItem(KEY) ?? undefined;
    history.replaceState(null, "", location.pathname);
    sessionStorage.setItem(KEY, fromLink);
  } catch {
    // then the key is only good until the page is loaded again
  }
  return fromLink;
}

export type Connection = "connecting" | "live" | "lost";

export class RemoteSession extends MarketView {
  readonly shared = true;
  readonly canChangePhase: boolean;
  connection: Connection = "connecting";
  /** Traders on the server. */
  online = 0;
  /** Events that this copy does not have yet. */
  behind = 0;
  private readonly copy = new Replica();

  /** `onBroken` is called when this copy can't go on; a new session has to start from the beginning of the log. */
  constructor(
    private readonly token: string,
    private readonly operator: string | undefined,
    private readonly onBroken: (why: string) => void,
  ) {
    super();
    this.canChangePhase = operator !== undefined;
  }

  current(): EngineState {
    return this.copy.current();
  }

  /** The last event after which this copy had the same state hash as the server. */
  checked(): number {
    return this.copy.checked();
  }

  /** Follow the server's log until `signal` is aborted. If the connection is lost, try again and go on from the same event. */
  async follow(signal: AbortSignal): Promise<void> {
    let pause = 0;
    while (!signal.aborted) {
      try {
        // 0 is never right, because we are there: the first answer after a lost connection comes at once.
        const known = this.connection === "live" ? this.online : 0;
        // Not from the browser's cache: it would hold back the same request of a second window until the first one has
        // its answer.
        const res = await fetch(`api/log?${this.where()}&online=${known}`, { headers: this.headers(), signal, cache: "no-store" });
        const r = (await res.json()) as LogReply | Problem;
        if ("why" in r && r.why === "other log") return this.onBroken(r.error);
        if ("error" in r) throw new Error(r.error);
        pause = 0;
        this.connection = "live";
        if (!this.take(r)) return;
      } catch {
        if (signal.aborted) return;
        this.connection = "lost";
        this.changed();
        pause = Math.min(4_000, Math.max(500, pause * 2));
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  }

  async send(command: EngineCommand): Promise<Result<HistoryEntry>> {
    const { orderId, participant, ...rest } = { orderId: undefined, participant: undefined, ...command };
    const body = participant === undefined && orderId !== undefined ? { ...rest, orderId } : rest; // the server numbers new orders
    let r: OrderReply | Problem;
    try {
      const res = await fetch(`api/orders?${this.where()}`, { method: "POST", headers: this.headers(), body: JSON.stringify(body) });
      r = (await res.json()) as OrderReply | Problem;
    } catch {
      return err("No answer from the server. If the order got there, it shows up in the event log.");
    }
    if ("error" in r) return err(r.error);
    this.take(r);
    const entry = this.history[r.seq - 1];
    return entry === undefined ? err(`This is event ${r.seq}. The page is still catching up.`) : ok(entry);
  }

  private where(): string {
    const { after, crc } = this.copy.position();
    return `after=${after}&crc=${crc}`;
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      authorization: `Bearer ${this.token}`,
      ...(this.operator === undefined ? {} : { "x-operator": this.operator }),
    };
  }

  /** Apply what the server sent. False if this copy is broken. */
  private take(r: LogReply): boolean {
    const done = this.copy.absorb(r, (event, outputs) => this.record(event, outputs, this.sender(event)));
    this.online = r.online;
    this.behind = Math.max(0, r.last - this.copy.position().after);
    this.changed();
    if (!done.ok) this.onBroken(done.error);
    return done.ok;
  }

  /** Who sent a command. Cancels and amends do not say it, but only the owner of an order can send them. */
  private sender({ command }: SequencedEvent): string {
    if ("participant" in command) return command.participant;
    return "orderId" in command ? (this.current().book.ownerOf(command.orderId) ?? "") : "operator";
  }
}
