// How a page keeps its name (D75), against a real market with a clock of the test, and a browser that several tabs share.

import { describe, expect, it } from "vitest";
import { Membership, type Ask, type MembershipOptions } from "../../src/server/membership.js";
import type { Market } from "../../src/server/market.js";
import { RETURN_MS, TOKEN_MS } from "../../src/server/names.js";
import type { JoinReply, Problem } from "../../src/server/protocol.js";
import { buy, ManualClock, openMarket } from "../support/server.js";

/** A browser: its tabs share the stored tokens. `net` can hold an answer back or lose it. */
class Browser {
  readonly stored = new Map<string, string>();
  readonly asked: string[] = [];
  net: (reply: JoinReply | Problem, path: string) => Promise<JoinReply | Problem> = async (r) => r;
  onSleep: () => void = () => {};
  constructor(readonly market: Market, readonly clock: ManualClock, readonly canStore = true) {}
  private readonly ask: Ask = async (path, body, token) => {
    this.asked.push(path);
    const { name, token: old } = body as { name?: string; token?: string };
    const who = this.market.who(token);
    const r = path === "api/join" ? this.market.join(name, old) : who === undefined ? { ok: false as const, why: "not signed in" as const, error: "no" } : this.market.revoke(who, path === "api/password" ? (body as { newPassword: string }).newPassword : undefined);
    return this.net(r.ok ? r.value : { why: r.why, error: r.error }, path);
  };
  readonly o: MembershipOptions = {
    ask: this.ask,
    store: { read: (name) => this.stored.get(name), write: (name, token) => (this.canStore ? void this.stored.set(name, token) : undefined) },
    now: () => this.clock.ms,
    sleep: async (ms) => {
      this.clock.ms += ms;
      this.onSleep();
      await new Promise((r) => setTimeout(r, 1));
    },
  };
  async open(name = "Asha"): Promise<Membership> {
    const r = await Membership.join(name, this.o);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }
}

function setUp(canStore = true) {
  const clock = new ManualClock();
  const market = openMarket(undefined, clock);
  return { clock, market, browser: new Browser(market, clock, canStore), good: (m: Membership) => market.who(m.current()) === m.participant };
}
const trade = (market: Market, page: Membership) => market.submit(page.participant, buy(90, 1));

describe("a page that is open for long", () => {
  it.each([true, false])("always has a good token, without asking all the time (storage: %s)", async (canStore) => {
    const { clock, market, browser, good } = setUp(canStore);
    const page = await browser.open();
    trade(market, page);
    for (let minute = 0; minute < 48 * 60; minute++) {
      await page.renewInTime();
      expect(good(page)).toBe(true);
      clock.ms += 60_000;
    }
    expect(browser.asked.length).toBeLessThan(70);
  });

  it("gets a new one after a long sleep, and none if the name is somebody else's by then", async () => {
    const { clock, market, browser, good } = setUp();
    const page = await browser.open();
    trade(market, page);
    clock.ms += RETURN_MS - 10_000;
    const old = page.current();
    expect([good(page), await page.renew(old), good(page)]).toEqual([false, true, true]);
    clock.ms += RETURN_MS;
    expect(await page.renew(page.current())).toBe(false);
  });

  it("does not take a busy or silent server for a refusal", async () => {
    const { browser } = setUp();
    const page = await browser.open();
    const before = page.current();
    browser.net = async () => ({ why: "too fast", error: "slowly" });
    await expect(page.renew(before)).rejects.toThrow("slowly");
    browser.net = () => Promise.reject(new Error("no answer"));
    await expect(page.renew(before)).rejects.toThrow("no answer");
    browser.net = async (r) => r;
    expect(await page.renew(before)).toBe(true);
  });

  it("asks once if several requests are refused at the same time", async () => {
    const { clock, browser, good } = setUp();
    const page = await browser.open();
    clock.ms += TOKEN_MS;
    const old = page.current();
    expect(await Promise.all([page.renew(old), page.renew(old), page.renew(old)])).toEqual([true, true, true]);
    expect([browser.asked.length, good(page)]).toEqual([2, true]);
  });
});

describe("a command", () => {
  it("goes again with a new token if the old one was too old; without a token nothing is said about it", async () => {
    const { clock, market, browser } = setUp();
    const page = await browser.open();
    const sent: string[] = [];
    const send = () =>
      page.send(async (token) => {
        sent.push(token);
        const who = market.who(token);
        return who === undefined ? { status: 401 } : market.submit(who, buy(90, 1, { ref: "r1" })).ok ? { status: 200 } : { status: 400 };
      });
    clock.ms += TOKEN_MS;
    expect(await send()).toEqual({ status: 200 });
    expect([new Set(sent).size, market.last()]).toEqual([2, 2]);
    clock.ms += RETURN_MS;
    await expect(send()).rejects.toThrow("this name is signed out");
    const { length } = browser.asked;
    expect(await page.send(async () => ({ status: 403 }))).toEqual({ status: 403 });
    expect(browser.asked).toHaveLength(length); // a refusal that has nothing to do with the token
    const stranger = await Membership.join("Asha", new Browser(market, clock).o);
    expect([stranger.ok, "error" in stranger && stranger.error]).toEqual([false, "somebody else has the name Asha on this server"]);
  });
});

describe("sign out elsewhere", () => {
  it("leaves this page signed in, also if its other request is refused before the answer is there", async () => {
    const { browser, good } = setUp();
    const page = await browser.open();
    const old = page.current();
    let answer = () => {};
    browser.net = (r, path) => (path === "api/revoke" ? new Promise((done) => (answer = () => done(r))) : Promise.resolve(r));
    const signOut = page.signOutElsewhere();
    const poll = page.renew(old); // the request that was waiting got 401
    await new Promise((r) => setTimeout(r, 5));
    answer();
    expect([(await signOut).ok, await poll, good(page), browser.asked]).toEqual([true, true, true, ["api/join", "api/revoke"]]);
  });

  it("signs out another browser, but not another tab of this one", async () => {
    const { clock, market, browser, good } = setUp();
    const page = await browser.open();
    const tab = await browser.open();
    const elsewhere = new Browser(market, clock);
    elsewhere.stored.set("Asha", page.current());
    const other = await elsewhere.open();
    const old = [tab.current(), other.current()] as const;
    // The tab is told before this page has its answer.
    let answer = () => {};
    browser.net = (r, path) => (path === "api/revoke" ? new Promise((done) => (answer = () => done(r))) : Promise.resolve(r));
    const signOut = page.signOutElsewhere();
    await new Promise((r) => setTimeout(r, 1));
    browser.onSleep = () => answer();
    const inTab = tab.renew(old[0]);
    await signOut;
    expect([await inTab, good(tab), good(page)]).toEqual([true, true, true]);
    expect([await other.renew(old[1]), good(other)]).toEqual([false, false]);
  });

  it("says why it did not work", async () => {
    const { clock, browser } = setUp();
    const page = await browser.open();
    clock.ms += TOKEN_MS;
    expect(await page.signOutElsewhere()).toEqual({ ok: false, error: "no" });
  });
});

describe("a password (D95)", () => {
  it("signs out another browser, but neither this page nor another tab of it; and it is known that there is one", async () => {
    const { market, clock, browser, good } = setUp();
    const [page, tab] = [await browser.open(), await browser.open()];
    trade(market, page);
    const other = new Browser(market, clock);
    other.stored.set("Asha", page.current());
    const far = await other.open();
    expect([page.hasPassword, far.hasPassword]).toEqual([false, false]);
    expect(await page.setPassword(undefined, "the record of one")).toEqual({ ok: true, value: undefined });
    expect([good(page), page.hasPassword, good(tab), good(far)]).toEqual([true, true, false, false]);
    expect([await tab.renew(tab.current()), good(tab), tab.hasPassword]).toEqual([true, true, true]);
    expect([await far.renew(far.current()), good(far)]).toEqual([false, false]);
    expect((await browser.open()).hasPassword).toBe(true); // also after the page is loaded again
  });

  it("changes nothing if it is refused, and a page whose name can't be taken any more is signed out instead of asking for ever", async () => {
    const { browser } = setUp();
    const page = await browser.open();
    const token = page.current();
    browser.net = async () => ({ why: "not allowed", error: "this is not the password that you have now" });
    expect(await page.setPassword("wrong", "another one")).toEqual({ ok: false, error: "this is not the password that you have now" });
    expect([page.current(), browser.stored.get("Asha"), page.hasPassword]).toEqual([token, token, false]);
    expect(await page.renew(page.current())).toBe(false);
  });
});
