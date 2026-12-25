// Sending a command through a bad network (D60): it is in the market once or not at all, and what the sender is told is true.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compose, deliver, GIVE_UP_MS, newRef, TRY_MS, verdict, type Answer, type Outcome } from "../../src/server/sender.js";
import { BURST, type Market } from "../../src/server/market.js";
import { START, type LogReply } from "../../src/server/protocol.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { ref } from "../../src/domain/types.js";
import { buy, join, openMarket } from "../support/server.js";

/** A clock that jumps to the next moment for which somebody waits. */
class JumpingClock {
  ms = 1_000_000;
  private readonly alarms: { readonly at: number; readonly ring: () => void }[] = [];
  now = (): number => this.ms;
  sleep = (ms: number): Promise<void> => new Promise((ring) => this.alarms.push({ at: this.ms + ms, ring }));
  /** Let the time pass until `done` has a result, or until nobody waits any more. */
  async run<T>(done: Promise<T>): Promise<T | undefined> {
    let result: { value: T } | undefined;
    void done.then((value) => (result = { value }));
    for (;;) {
      await new Promise((r) => setImmediate(r)); // everything that can happen now has happened
      if (result !== undefined) return result.value;
      const next = this.alarms.sort((a, b) => a.at - b.at).shift();
      if (next === undefined) return undefined;
      this.ms = Math.max(this.ms, next.at);
      next.ring();
    }
  }
}

const never = new Promise<never>(() => {});
const ok = (seq: number): Answer => ({ status: 200, body: { seq, lines: [], last: seq, online: 1 } });

/** Send with a list of what happens to every try, and note when each one starts. */
async function sendWith(tries: (() => Promise<Answer>)[], inLog: (clock: JumpingClock) => Promise<number> = () => never) {
  const clock = new JumpingClock();
  const start = clock.ms;
  const at: number[] = [];
  const aborted: boolean[] = [];
  let silences = 0;
  const message = compose({ type: "Cancel", orderId: 7 });
  const post = (text: string, signal: AbortSignal) => {
    expect(JSON.parse(text)).toEqual({ type: "Cancel", orderId: 7, ref: message.ref }); // the same ref every time
    const n = at.push(clock.ms - start) - 1;
    signal.addEventListener("abort", () => (aborted[n] = true));
    return (tries[n] ?? tries.at(-1) ?? (() => never))();
  };
  const outcome = await clock.run(deliver({ message, post, inLog: inLog(clock), onSilence: () => silences++, clock }));
  return { outcome, at, aborted, silences, took: clock.ms - start };
}

describe("deliver", () => {
  const nobody = () => Promise.reject(new Error("no connection"));

  it("sends once if the answer is definite", async () => {
    expect(await sendWith([async () => ok(7)])).toEqual({ outcome: { kind: "logged", seq: 7 }, at: [0], aborted: [true], silences: 0, took: 0 });
    const no = { status: 404, body: { why: "unknown order", error: "there is no order 7" } };
    expect(await sendWith([async () => no])).toMatchObject({ outcome: { kind: "refused", error: "there is no order 7" }, at: [0] });
  });

  it("sends again after 0.5, 1, 2 and 4 seconds, and gives up after 10", async () => {
    expect(await sendWith([nobody])).toEqual({ outcome: { kind: "not known" }, at: [0, 500, 1_500, 3_500, 7_500], aborted: [true, true, true, true, true], silences: 5, took: GIVE_UP_MS });
    expect(await sendWith([nobody, nobody, async () => ok(3)])).toMatchObject({ outcome: { kind: "logged", seq: 3 }, at: [0, 500, 1_500], silences: 2, took: 1_500 });
  });

  it("does not wait for ever for one answer", async () => {
    expect(await sendWith([() => never])).toMatchObject({ outcome: { kind: "not known" }, at: [0, TRY_MS + 500, 2 * TRY_MS + 1_500], silences: 3, took: GIVE_UP_MS });
  });

  it("is content when the command shows up in the log, while it waits for an answer or for the next try", async () => {
    for (const ms of [200, TRY_MS + 200]) {
      const r = await sendWith([() => never], (clock) => clock.sleep(ms).then(() => 9));
      expect(r).toMatchObject({ outcome: { kind: "logged", seq: 9 }, at: [0], took: ms });
    }
  });
});

describe("what an answer says", () => {
  const say = (status: number, body: unknown) => verdict({ status, body });

  it("a seq is the place in the log; a refusal by the server is final, except too fast", () => {
    expect(say(200, { seq: 5 })).toEqual({ kind: "logged", seq: 5 });
    for (const [status, why] of [[400, "bad request"], [401, "not signed in"], [403, "not allowed"], [404, "unknown order"], [409, "used"]] as const) {
      expect(say(status, { why, error: "text" })).toEqual({ kind: "refused", error: "text" });
    }
    expect(say(429, { why: "too fast", error: "text" })).toBeUndefined();
  });

  it("everything else says nothing: a server that can't go on, a page from somewhere in between, an empty answer", () => {
    for (const status of [500, 502, 503]) expect(say(status, { why: "stopped", error: "text" })).toBeUndefined();
    for (const body of ["<html>", null, undefined, {}, [], { seq: "5" }, { why: "x" }, { error: "x" }, { why: 5, error: "x" }, { why: "x", error: 5 }]) {
      for (const status of [200, 302, 400, 404, 499]) expect(say(status, body), JSON.stringify(body)).toBeUndefined();
    }
    expect(say(201, { seq: 5 })).toBeUndefined();
    expect(say(399, { why: "x", error: "x" })).toBeUndefined();
  });
});

it("a new ref is a valid one, and always another one", () => {
  const refs = Array.from({ length: 200 }, newRef);
  for (const r of refs) expect(ref(r)).toEqual({ ok: true, value: expect.stringMatching(/^[0-9a-f]{32}$/) });
  expect(new Set(refs).size).toBe(200);
  for (let i = 0; i < 32; i++) expect(new Set(refs.map((r) => r[i])).size).toBeGreaterThan(8); // no digit is always the same
});

// ---------- a whole network that is bad ----------

/** What happens to one copy of a command on its way. All times in ms. */
const fateArb = fc.record({
  there: fc.option(fc.oneof({ weight: 6, arbitrary: fc.nat(300) }, { weight: 1, arbitrary: fc.nat(30_000) }), { freq: 4, nil: undefined }), // undefined: lost
  twice: fc.option(fc.nat(30_000), { freq: 8, nil: undefined }), // another copy arrives so much later
  back: fc.option(fc.nat(300), { freq: 3, nil: undefined }), // undefined: the answer is lost
  instead: fc.constantFrom("nothing", "nothing", "an error page", "a closed connection"), // what the sender gets if something is lost
});
const clickArb = fc.record({
  wait: fc.oneof(fc.nat(60), fc.nat(5_000)), // since the click before
  kind: fc.constantFrom("order", "order", "order", "order", "amend", "bad"),
  fates: fc.array(fateArb, { minLength: 6, maxLength: 6 }),
  log: fc.option(fc.nat(12_000), { freq: 2, nil: undefined }), // when the sender sees the log; undefined: not at all
  powerCut: fc.option(fc.nat(6_000), { freq: 10, nil: undefined }), // the server is gone so long after the click, and then back
});
type Click = { readonly wait: number; readonly kind: string; readonly fates: readonly { there?: number; twice?: number; back?: number; instead: string }[]; readonly log?: number; readonly powerCut?: number };
type Change = { readonly noRefs?: boolean; readonly tooFastIsFinal?: boolean };

/** Every click sends one command, one after the other. Returns what the sender was told, and what the log has in the end. */
async function live(clicks: readonly Click[], change: Change = {}) {
  const clock = new JumpingClock();
  const fs = new MemoryFileSystem();
  let market: Market | undefined = openMarket(fs, clock);
  const { who } = join(market, "Asha");
  market.submit(who, buy(50, 5)); // order 1, for the amends
  const logged = () => (openMarket(fs, clock).read(START) as LogReply).lines.map((l) => JSON.parse(l) as { seq: number; ref?: string });
  const told: { ref: string; outcome: Outcome }[] = [];
  let latest = Promise.resolve();
  /** One copy gets to the server. */
  const arrive = (body: object): Answer | undefined => {
    const r = market?.submit(who, body);
    if (r === undefined) return undefined; // there is no server now
    if (r.ok) return ok(r.value);
    return { status: r.why === "too fast" ? (change.tooFastIsFinal === true ? 400 : 429) : 400, body: { why: change.tooFastIsFinal === true ? "bad request" : r.why, error: r.error } };
  };
  const later = (ms: number, work: () => void): void => {
    latest = Promise.all([latest, clock.sleep(ms).then(work)]).then(() => {});
  };
  const all = (async () => {
    for (const [i, { wait, kind, fates, log, powerCut }] of clicks.entries()) {
      await clock.sleep(wait);
      const command = kind === "bad" ? buy(0, 1) : kind === "amend" ? { type: "Amend", orderId: 1, newTotalQty: 1 + (i % 9) } : buy(60 + i, 1);
      const message = compose(command);
      const own = message.ref;
      if (powerCut !== undefined) {
        later(powerCut, () => {
          fs.crash(() => 0);
          market = undefined;
        });
        later(powerCut + 700, () => (market = openMarket(fs, clock)));
      }
      let n = 0;
      const post = async (text: string): Promise<Answer> => {
        const { ref: sent, ...rest } = JSON.parse(text) as { ref: string };
        const body = change.noRefs === true ? rest : { ...rest, ref: sent };
        const { there, twice, back, instead } = fates[n++ % fates.length] as Click["fates"][number];
        if (twice !== undefined) later(twice, () => void arrive(body));
        if (there !== undefined && there > TRY_MS) later(there, () => void arrive(body)); // too late for an answer
        else if (there !== undefined) {
          await clock.sleep(there);
          const answer = arrive(body);
          if (answer !== undefined && back !== undefined) return clock.sleep(back).then(() => answer);
        }
        if (instead === "nothing") return never;
        if (instead === "an error page") return { status: 502, body: "<html>Bad gateway</html>" };
        throw new Error("the connection was closed");
      };
      const inLog = log === undefined ? never : clock.sleep(log).then(() => logged().find((e) => e.ref === own)?.seq ?? never);
      told.push({ ref: own, outcome: await deliver({ message, post, inLog, onSilence: () => {}, clock }) });
    }
  })();
  await clock.run(all);
  await clock.run(new Promise((done) => void clock.sleep(60_000).then(() => latest.then(done)))); // now all late copies have arrived
  const events = logged().slice(2);
  /** What was said and is not true. */
  const wrong = told.filter(({ ref: own, outcome: o }) => {
    const places = events.filter((e) => e.ref === own).map((e) => e.seq);
    return places.length > 1 || (o.kind === "logged" && places[0] !== o.seq) || (o.kind === "refused" && places.length !== 0);
  });
  return { told, wrong, events: events.length };
}

describe("through a network that loses, repeats and delays, to a server that loses its power", () => {
  const clicksArb = fc.array(clickArb, { minLength: 1, maxLength: 30, size: "max" });
  /** Here nothing gets lost, but copies come later, and the clicks are so quick that the limit is reached. */
  const quickFate = fc.record({ there: fc.nat(9), back: fc.nat(9), twice: fc.option(fc.nat(30_000), { freq: 3, nil: undefined }), instead: fc.constant("nothing") });
  const rushArb = fc.array(fc.record({ wait: fc.nat(9), kind: fc.constant("order"), fates: fc.array(quickFate, { minLength: 6, maxLength: 6 }) }), { minLength: BURST + 5, maxLength: BURST + 20 });
  const runs = Number(process.env["PROP_RUNS"] ?? 100);

  it("a command is in the log at most once, and what its sender is told is true, also after the last late copy has arrived (property)", async () => {
    const seen = { logged: 0, refused: 0, "not known": 0, "not known, but in the log": 0 };
    await fc.assert(
      fc.asyncProperty(fc.oneof({ weight: 3, arbitrary: clicksArb }, { weight: 1, arbitrary: rushArb }), async (clicks) => {
        const { told, wrong, events } = await live(clicks);
        expect(wrong).toEqual([]);
        expect(events).toBeLessThanOrEqual(clicks.length);
        for (const { outcome } of told) seen[outcome.kind]++;
        seen["not known, but in the log"] += events - told.filter((t) => t.outcome.kind === "logged").length;
      }),
      { numRuns: runs },
    );
    for (const [what, n] of Object.entries(seen)) expect(n, what).toBeGreaterThan(5); // every case really occurs
  });

  it("without refs the same clicks give more orders than there were clicks", async () => {
    let tooMany = 0;
    for (const clicks of fc.sample(clicksArb, { numRuns: 60, seed: 7 })) if ((await live(clicks, { noRefs: true })).events > clicks.length) tooMany++;
    expect(tooMany).toBeGreaterThan(20);
  });

  it("if too fast were a final answer, some orders that were called refused would be in the log", async () => {
    let [wrongly, really] = [0, 0];
    for (const clicks of fc.sample(rushArb, { numRuns: 20, seed: 7 })) {
      wrongly += (await live(clicks, { tooFastIsFinal: true })).wrong.filter((t) => t.outcome.kind === "refused").length;
      really += (await live(clicks)).wrong.length;
    }
    expect([wrongly > 20, really]).toEqual([true, 0]);
  });
});
