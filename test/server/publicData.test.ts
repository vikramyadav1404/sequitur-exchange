// What everybody may see without a name (D96): prices, quantities and trades. Not whose they are, and not that something happened of which he may not know.

import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { ParticipantId, SeqNo, SequencedEvent } from "../../src/domain/types.js";
import { levelsOf } from "../../src/marketdata/feed.js";
import { indicative, initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { createMarketServer, type HttpOptions } from "../../src/server/http.js";
import { EVERY_MS, MOST_LEVELS, MOST_TRADES, PublicFeed } from "../../src/server/publicData.js";
import type { PublicData } from "../../src/server/protocol.js";
import { Market } from "../../src/server/market.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { buy, DIR, join, ManualClock, sell } from "../support/server.js";

const stop: (() => void)[] = [];
afterEach(() => stop.splice(0).forEach((f) => f()));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A market with its public side. */
function setUp(fs = new MemoryFileSystem(), clock = new ManualClock()) {
  let feed: PublicFeed | undefined;
  const market = Market.open({ fs, dir: DIR, clock, makeKey: () => "a key of this test", onEvent: (event, outputs) => feed?.event(event, outputs) });
  if (!(market instanceof Market)) throw new Error("no market");
  feed = new PublicFeed(() => market.state());
  stop.push(() => feed?.close());
  return { fs, clock, market, feed };
}
/** Everybody has seen what there is now: the timer of the feed was there first and has less to wait, so it has its turn before this one, also when both are late. */
const settle = () => sleep(EVERY_MS + 30);
const view = ({ at: _, ...rest }: PublicData) => rest;

describe("what everybody may see", () => {
  it("is this and nothing else: phase, halt, last price, all lots at each price, and the last trades", async () => {
    const { market, feed, clock } = setUp();
    const [asha, ravi] = [join(market, "Asha").who, join(market, "Ravi").who];
    expect(view(feed.read())).toEqual({ phase: "Continuous", halted: false, lastPrice: null, bids: [], asks: [], trades: [] });
    for (const command of [buy(97, 5), buy(97, 2), buy(95, 1), sell(103, 4)]) market.submit(asha, { ...command, ref: `secret-${command.qty}` });
    clock.ms = 1_700_000_000_123;
    market.submit(ravi, sell(97, 6));
    await settle();
    const { at, ...rest } = feed.read();
    expect(rest).toEqual({ phase: "Continuous", halted: false, lastPrice: 97, bids: [[97, 1], [95, 1]], asks: [[103, 4]], trades: [{ ts: 1_700_000_000_123, price: 97, qty: 5, side: "Sell" }, { ts: 1_700_000_000_123, price: 97, qty: 1, side: "Sell" }] });
    expect(at).toMatch(/^[0-9a-f]{8}-1$/);
    const text = JSON.stringify(feed.read());
    for (const secret of [asha, ravi, "Asha", "Ravi", "secret", "orderId", "seq", "participant", "maker"]) expect(text, secret).not.toContain(secret);
  });

  it("does not change, and says nothing, when something happens of which nobody else may know", async () => {
    const { market, feed } = setUp();
    const [asha, boss] = [join(market, "Asha").who, join(market, "Boss").who];
    market.submit(asha, buy(97, 5));
    await settle();
    const before = feed.read();
    const news = feed.news(before.at, new AbortController().signal).then(() => "news");
    market.submit(asha, buy(97, 1_000)); // above her limit
    market.submit(asha, { type: "NewIOC", side: "Buy", price: 90, qty: 1 }); // nobody is there
    market.submit(asha, { type: "Cancel", orderId: 1 });
    market.submit(asha, buy(97, 5)); // all of this in less than one look: the same lots at the same price
    market.submit(boss, { type: "Disable", participant: boss }, true); // he has no order
    market.submit(asha, { type: "CancelAll" });
    market.submit(asha, buy(97, 5));
    join(market, "Mei");
    market.revoke(asha);
    expect(market.last()).toBeGreaterThan(7);
    await settle();
    expect(feed.read()).toBe(before);
    expect(await Promise.race([news, sleep(20).then(() => "nothing")])).toBe("nothing");
    market.submit(boss, { type: "Halt" }, true);
    expect(await news).toBe("news");
    expect(view(feed.read())).toEqual({ ...view(before), halted: true });
  });

  it("is the book of the engine at every moment, in markets of all kinds (fixed seeds); orders that wait for an auction only count in its price", () => {
    let [auctions, most] = [0, 0];
    for (let seed = 1; seed <= 25; seed++) {
      let state: EngineState = initialState();
      let now = 0;
      const feed = new PublicFeed(() => state, () => now);
      const made: PublicData["trades"][number][] = [];
      for (const [i, command] of haltMix(seed, 600, true).entries()) {
        const event: SequencedEvent = { seq: (i + 1) as SeqNo, ts: 1_000 + i, command };
        const r = stepInPlace(state, event);
        state = r.state;
        feed.event(event, r.outputs);
        for (const o of r.outputs) if (o.type === "Fill") made.push({ ts: event.ts, price: o.price, qty: o.qty, side: expect.stringMatching(/^(Buy|Sell|Auction)$/) as never });
        (feed as unknown as { make: () => void }).make();
        now += EVERY_MS;
        const seen = feed.read();
        const all = levelsOf(state.book);
        expect([seen.bids, seen.asks], `seed ${seed}, event ${event.seq}`).toEqual([all.bids.slice(0, MOST_LEVELS), all.asks.slice(0, MOST_LEVELS)]);
        expect([seen.halted, seen.lastPrice, seen.trades]).toEqual([state.haltedAt > 0, state.risk.lastTradePrice ?? null, made.slice(-MOST_TRADES)]);
        const auction = indicative(state);
        expect(seen.auction).toEqual(auction === undefined ? undefined : { price: auction.price, volume: auction.volume });
        expect(Object.keys(seen)).toEqual(["at", "phase", "halted", "lastPrice", "bids", "asks", ...(auction === undefined ? [] : ["auction"]), "trades"]);
        if (auction !== undefined) auctions++;
      }
      most = Math.max(most, made.length);
      feed.close();
    }
    expect([auctions > 1_000, most > 20]).toEqual([true, true]);
  });

  it("shows the best twenty prices of each side and the last fifty trades, however many there are", async () => {
    const { market, feed, clock } = setUp();
    const [asha, ravi] = [join(market, "Asha").who, join(market, "Ravi").who];
    const send = (who: ParticipantId, command: object) => {
      clock.ms += 1_000;
      expect(market.submit(who, command).ok).toBe(true);
    };
    for (let i = 0; i < 30; i++) send(asha, buy(60 + i, 1 + i)), send(asha, sell(139 - i, 1 + i));
    for (let i = 0; i < 60; i++) send(asha, i % 2 === 0 ? buy(100, 1 + i) : sell(100, 1 + i)), send(ravi, i % 2 === 0 ? sell(100, 1 + i) : buy(100, 1 + i));
    await settle();
    const { bids, asks, trades } = feed.read();
    expect([bids.length, bids[0], bids.at(-1)]).toEqual([MOST_LEVELS, [89, 30], [70, 11]]);
    expect([asks.length, asks[0], asks.at(-1)]).toEqual([MOST_LEVELS, [110, 30], [129, 11]]);
    expect([trades.length, trades[0]?.qty, trades.at(-1)?.qty]).toEqual([MOST_TRADES, 11, 60]);
    expect([MOST_LEVELS, MOST_TRADES]).toEqual([20, 50]);
  });

  it("two markets in which the same is on offer look the same, whoever trades there and whatever was refused", async () => {
    const looks = await Promise.all([["Asha", "Ravi"], ["Mei", "Tom"]].map(async ([a, b], k) => {
      const { market, feed } = setUp();
      const [one, two] = [join(market, a as string).who, join(market, b as string).who];
      const send = (who: ParticipantId, body: object) => market.submit(who, { ...body, ref: `${a}${market.last()}` });
      send(one, buy(97, 5));
      if (k === 1) for (let i = 0; i < 9; i++) send(two, buy(97, 1_000)); // refused
      send(k === 0 ? one : two, buy(97, 3)); // one trader with two orders, or two with one
      send(two, sell(99, 2));
      send(one, buy(99, 1));
      await settle();
      return view(feed.read());
    }));
    expect(looks[0]).toMatchObject({ bids: [[97, 8]], trades: [{ price: 99, qty: 1, side: "Buy" }] });
    expect(looks[1]).toEqual(looks[0]);
  });

  it("is made four times a second at most, and the last change is always in it", async () => {
    const { market, feed, clock } = setUp();
    const { who } = join(market, "Asha");
    const seen = new Set<string>();
    const begun = performance.now();
    let n = 0;
    while (n < 200) {
      await sleep(5);
      // One command for every 5 ms that are over, however late this wakes up: the clock of Windows has only 64 ticks a second, and a busy computer takes even longer.
      for (const due = Math.min(200, (performance.now() - begun) / 5); n < due; n++) {
        market.submit(who, n % 2 === 0 ? buy(90 - (n % 7), 1) : { type: "CancelAll" });
        clock.ms += 2_000; // so that no limit for his commands holds him back
      }
      seen.add(feed.read().at);
    }
    expect([market.last(), market.submit(who, { type: "CancelAll" }).ok]).toEqual([201, true]);
    market.submit(who, sell(111, 7));
    await settle();
    expect(seen.size).toBeLessThan(7);
    expect(feed.read()).toMatchObject({ bids: [], asks: [[111, 7]] });
  });

  it("costs one look for however many events there are in that time; what somebody has got does not change under his hands, and a trade alone is news, too", async () => {
    const { market, clock } = setUp();
    let looks = 0;
    const feed = new PublicFeed(() => (looks++, market.state()));
    stop.push(() => feed.close());
    const [asha, ravi] = [join(market, "Asha").who, join(market, "Ravi").who];
    const send = (who: ParticipantId, command: object) => {
      const r = market.submit(who, command);
      if (!r.ok) throw new Error(r.error);
      clock.ms += 1_000;
      const line = JSON.parse(market.lineOf(r.value)) as SequencedEvent;
      feed.event(line, command === trade ? [{ type: "Fill", makerId: 1 as never, takerId: 2 as never, price: 97 as never, qty: 1 as never }] : []);
    };
    const trade = sell(97, 1);
    send(asha, buy(97, 5));
    send(ravi, trade);
    send(asha, buy(97, 1));
    await settle();
    const first = feed.read();
    const text = JSON.stringify(first);
    expect(first).toMatchObject({ lastPrice: 97, bids: [[97, 5]], trades: [{ price: 97, qty: 1 }] });
    looks = 0;
    for (let i = 0; i < 40; i++) send(ravi, trade), send(asha, buy(97, 1)); // in the end the same is on offer as before
    expect(JSON.stringify(first)).toBe(text);
    await settle();
    expect(looks).toBeLessThan(4);
    expect([feed.read().bids, feed.read().trades.length, feed.read().at === first.at]).toEqual([[[97, 5]], 41, false]);
  });

  it("goes on after a restart with the book and the last price; the trades from before are not in it, and nobody waits for news of the old one", async () => {
    const first = setUp();
    const { who } = join(first.market, "Asha");
    const other = join(first.market, "Ravi").who;
    first.market.submit(who, buy(97, 5));
    first.market.submit(other, sell(97, 2));
    await settle();
    const { at } = first.feed.read();
    first.market.close();
    const again = setUp(first.fs, first.clock);
    expect(view(again.feed.read())).toMatchObject({ lastPrice: 97, bids: [[97, 3]], trades: [] });
    await again.feed.news(at, new AbortController().signal); // resolves at once
    expect(again.feed.read().at.split("-")[0]).not.toBe(at.split("-")[0]); // also when both have changed equally often
    expect(again.feed.watchers()).toBe(0);
  });
});

// ---------- over HTTP ----------

async function serve(more: Partial<HttpOptions> = {}) {
  const s = setUp();
  const heard: string[] = [];
  const server = createMarketServer({ market: s.market, page: "<!doctype html>", operatorKey: "o".repeat(32), onError: (e) => { throw e; }, openLog: false, publicData: s.feed, onHeard: (who) => heard.push(who), ...more });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  stop.push(() => (server.close(), server.closeAllConnections()));
  const get = async (path: string, token?: string) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });
    return { status: res.status, headers: res.headers, body: (await res.json()) as PublicData & { error?: string } };
  };
  return { ...s, get, heard };
}

describe("GET /api/market", () => {
  it("answers without a name, and that opens nothing else; a trader sees the same there", async () => {
    const { market, feed, get } = await serve();
    const asha = join(market, "Asha");
    market.submit(asha.who, buy(97, 5));
    await settle();
    const open = await get("/api/market");
    expect([open.status, open.body, open.headers.get("access-control-allow-origin")]).toEqual([200, feed.read(), null]);
    expect((await get("/api/market", asha.token)).body).toEqual(open.body);
    expect((await get("/api/market", "not a token")).body).toEqual(open.body);
    for (const path of ["/api/log?after=0", "/api/state", "/api/names"]) expect((await get(path)).status, path).toBeGreaterThanOrEqual(401);
    for (const query of ["?after=x&after=y", "?online=1", "?after=x&crc=1", "?"]) expect((await get(`/api/market${query}`)).status, query).toBe(query === "?" ? 200 : 400);
  });

  it("is closed unless the operator wants it", async () => {
    const { get } = await serve({ publicData: undefined as never });
    expect(await get("/api/market")).toMatchObject({ status: 403, body: { why: "not allowed" } });
  });

  it("with `after` the answer comes when there is something new, and at once if it is there already", async () => {
    const { market, get, feed } = await serve();
    const { who } = join(market, "Asha");
    const { at } = (await get("/api/market")).body;
    const waits = get(`/api/market?after=${at}`);
    await expect.poll(() => feed.watchers()).toBe(1);
    market.submit(who, buy(97, 5));
    expect((await waits).body.bids).toEqual([[97, 5]]);
    expect((await get(`/api/market?after=${at}`)).body.bids).toEqual([[97, 5]]);
    expect(feed.watchers()).toBe(0);
  });

  it("after a while without news it answers what there was; whoever goes away gives his place back", async () => {
    const { get, feed } = await serve({ waitMs: 80, limits: { watchingPerClient: 1 } });
    const { at } = feed.read();
    for (let i = 0; i < 3; i++) expect((await get(`/api/market?after=${at}`)).body).toEqual(feed.read());
    expect(feed.watchers()).toBe(0);
  });

  it("only so many can wait, one address has less, and that takes no place from the traders", async () => {
    const { market, get, feed } = await serve({ limits: { watching: 3, watchingPerClient: 2, waiting: 3 } });
    const { who, token } = join(market, "Asha");
    const { at } = feed.read();
    const waits = [get(`/api/market?after=${at}`), get(`/api/market?after=${at}`)];
    await expect.poll(() => feed.watchers()).toBe(2);
    expect(await get(`/api/market?after=${at}`)).toMatchObject({ status: 503, body: { error: "too many clients are watching" } });
    expect((await get("/api/market")).status).toBe(200); // whoever does not wait takes no place
    const crc = JSON.parse(market.lineOf(1)).crc as string;
    const log = get(`/api/log?after=1&crc=${crc}&online=1`, token);
    await expect.poll(() => market.waiting()).toBe(1);
    market.submit(who, buy(97, 5));
    expect([(await log).status, ...(await Promise.all(waits)).map((w) => w.status)]).toEqual([200, 200, 200]);
    const all = await serve({ limits: { watching: 1, watchingPerClient: 9 } });
    const only = all.get(`/api/market?after=${all.feed.read().at}`);
    await expect.poll(() => all.feed.watchers()).toBe(1);
    expect((await all.get(`/api/market?after=${all.feed.read().at}`)).status).toBe(503);
    all.market.submit(join(all.market, "Asha").who, buy(97, 5));
    expect((await only).status).toBe(200);
  });
});
