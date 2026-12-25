// SENDING A COMMAND THROUGH A NETWORK THAT LOSES THINGS (D60). Used by the web app. Knows no browser, so that the tests can
// run it in Node with a network and a clock of their own.
//
// A request can get lost, its answer can get lost, and both can come late. So a missing answer says nothing about the
// command. The way out: every command has a ref (D59), and as long as nothing is known for sure, the same command is sent
// again with the same ref. The server takes it only once, however often it comes.

/** What is known about a command in the end. */
export type Outcome =
  | { readonly kind: "logged"; readonly seq: number } // it is in the log, there
  | { readonly kind: "refused"; readonly error: string } // it is not in the log, and no copy of it will get in later
  | { readonly kind: "not known" };

export type Answer = { readonly status: number; readonly body: unknown };

/** One try may take this long. */
export const TRY_MS = 4_000;
/** The pause after a try without a definite answer. It doubles every time, up to the second number. */
const PAUSE_MS = [500, 4_000] as const;
/** After this time nothing is sent any more: a much later order may not be what its sender wants. */
export const GIVE_UP_MS = 10_000;

/** A command as it goes over the network. It keeps its ref, however often it is sent. */
export type Message = { readonly ref: string; readonly text: string };

export function compose(command: object): Message {
  const ref = newRef();
  return { ref, text: JSON.stringify({ ...command, ref }) };
}

export type Delivery = {
  readonly message: Message;
  /** Send the text once. Rejects if there is no answer. It should stop waiting when `signal` is aborted. */
  readonly post: (text: string, signal: AbortSignal) => Promise<Answer>;
  /** Resolves with the seq of the command when it is seen in the log, which is an answer, too. */
  readonly inLog: Promise<number>;
  /** Called whenever a try has brought nothing for sure. */
  readonly onSilence: () => void;
  readonly clock: { now(): number; sleep(ms: number): Promise<void> };
};

/** Send a command until it is known what has become of it, or until it is too late to send it. It can be called again. */
export async function deliver({ message, post, inLog, onSilence, clock }: Delivery): Promise<Outcome> {
  const seen = inLog.then((seq): Outcome => ({ kind: "logged", seq }));
  const until = clock.now() + GIVE_UP_MS;
  let pause: number = PAUSE_MS[0];
  for (;;) {
    const left = until - clock.now();
    if (left <= 0) return { kind: "not known" };
    const gone = new AbortController();
    const late = clock.sleep(Math.min(TRY_MS, left)).then(() => undefined);
    const outcome = await Promise.race([seen, post(message.text, gone.signal).then(verdict, () => undefined), late]);
    gone.abort();
    if (outcome !== undefined) return outcome;
    onSilence();
    const found = await Promise.race([seen, clock.sleep(Math.min(pause, Math.max(0, until - clock.now()))).then(() => undefined)]);
    if (found !== undefined) return found;
    pause = Math.min(PAUSE_MS[1], pause * 2);
  }
}

/**
 * What an answer says for sure, undefined if nothing. Sure is only what the server itself says about the command:
 * - An answer that is not from it, for example the error page of a tunnel in between, says nothing.
 * - With 500 or more the server says that it can't go on, not what has become of the command.
 * - "too fast" and "disabled" are about this moment. An earlier copy that is still on its way can get in a second later.
 * All other refusals are about the command itself, so they are the same for every copy of it.
 */
export function verdict({ status, body }: Answer): Outcome | undefined {
  const { seq, why, error } = Object(body) as { seq?: unknown; why?: unknown; error?: unknown };
  if (status === 200 && typeof seq === "number") return { kind: "logged", seq };
  if (status >= 400 && status < 500 && typeof why === "string" && typeof error === "string" && why !== "too fast" && why !== "disabled") return { kind: "refused", error };
  return undefined;
}

/** A new ref: 128 random bits. Not crypto.randomUUID(), which browsers only have on https pages and on localhost. */
export function newRef(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
