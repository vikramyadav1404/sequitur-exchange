// HTTP IN FRONT OF THE SHARED MARKET (D58). Uses only node:http. Everything is JSON, except the page:
//
//   GET  /                                  the web app, one HTML file
//   GET  /api/market?after=<at>             -> what everybody may see: prices, quantities and trades (D96), without a token. Only if the operator wants it. With
//                     `after` the answer comes when there is something else than what was `at`
//   GET  /livez                             -> {"ok":true}: the program answers
//   GET  /readyz                            -> {"ready":true}, or 503 and why not: it can take orders (docs/monitoring.md, D93)
//   GET  /metrics                           -> numbers for a program that watches the server, only with a key (src/server/watch.ts)
//   GET  /api/status                        -> {"market":"sequitur","last":123,"online":2,"phase":"Continuous","halted":null}
//        `halted`: the event that has halted the market, or null (D88)
//   POST /api/join    {"name":"Vikram"}     -> {"participant":"T-7K2M9QX4","name":"Vikram","token":"..."}   with "token": come back to a name
//        `participant` is what stands in the log for him. Everybody can read the log, so it does not have his name (D91)
//   GET  /api/names                         -> {"traders":[{"participant":"T-7K2M9QX4","name":"Vikram"}]}   only for the operator, with `x-operator`
//   GET  /api/state                         -> the engine's state after one of the last events (src/server/startState.ts, D81)
//   GET  /api/log?after=120&crc=cbf43926    -> {"lines":["{\"v\":3,\"seq\":121,...}",...],"last":123,"online":2,"check":{...}}
//   POST /api/orders?after=120&crc=cbf43926 -> the same and "seq", the place of this command in the log
//        {"type":"NewLimit","side":"Buy","price":100,"qty":5}   {"type":"Cancel","orderId":7}   (fields as in the log)
//        With "ref":"k7Qz", a number of the sender's own, the same command can be sent again if the answer got lost: it is
//        in the log only once, and the answer has the seq of the first one (D59).
//        {"type":"CancelAll"}   all open orders of the sender. Only for the operator, with `x-operator`:
//        {"type":"Halt"}   {"type":"Resume"}   {"type":"OperatorCancel","participant":"T-7K2M9QX4"}   {"type":"OperatorCancel","everybody":true}
//        {"type":"Disable","participant":"T-7K2M9QX4"}   {"type":"Enable","participant":"T-7K2M9QX4"}   (D92)
//        The reply to one of these seven has "answer", too: what the engine says, for example
//        [{"type":"Cancelled","orderId":7,"remainingQty":5},{"type":"AllCancelled","orders":1}] (docs/halt.md, D88)
//
// `after` and `crc` name the last event that the client has; /api/log answers at once if there are newer ones, and
// otherwise waits for the next one, up to WAIT_MS. So a client that asks again and again sees every event exactly once,
// in order, whatever happens to its connection. With `&online=2` the client also says how many traders it knows of; if
// that is not right any more, the answer comes at once, too. A refusal is {"why":"...","error":"..."} with a status of
// 400 or more.
// `authorization: Bearer <token>` says who sends an order, `x-operator` holds the operator's key. A token is good for an hour;
// /api/join gives a new one for an old one for 30 days (D75). And:
//   POST /api/alive   {"cancelAfter":60}    -> {"cancelAfter":60}: cancel all of my orders when you have heard nothing from me for so many seconds (D94)
//                     {"cancelAfter":0}      never (that is how it begins); {} changes nothing. Every request with a token is a sign of life
//   POST /api/register {"name":"Asha","password":"..."}  -> like join: a name that nobody has, with a password for it (D95)
//   POST /api/login    {"name":"Asha","password":"..."}  -> like join: another token, on any computer
//   POST /api/password {"password":"...","newPassword":"..."}  -> like join: another password for me, or a first one; then all tokens that I had
//                     before are worthless
//   POST /api/revoke  {}                    -> like join; all tokens that this trader had before are worthless
//                     {"name":"Asha"}       the same for somebody else, only for the operator; the name or the pseudonym
//
// Who is asking is found out in one place (`caller`), what he may do in another one (`Market.submit` and the calls themselves). What
// comes from the network is checked here before anything else looks at it: the host name, the site that a browser request comes
// from, the fields of the address and of the body (D77). How much one client can take is in src/server/limits.ts (D76).

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { promisify } from "node:util";
import { gzip, gzipSync } from "node:zlib";
import { participantId, type ParticipantId } from "../domain/types.js";
import { isTime, LEAST_S, MOST_S } from "./absent.js";
import { DamagedHistoryError } from "./history.js";
import { Budgets, clientOf, Places, Queue, type Rate } from "./limits.js";
import { deskOf, type Desk } from "./desk.js";
import { matches, problemWith, recordOf } from "./passwords.js";
import type { PublicFeed } from "./publicData.js";
import { countsFor, type Answer, type Market } from "./market.js";
import { same } from "./names.js";
import type { ClusterStatus, Cursor, NamesReply, NewNames, StatusReply, Why } from "./protocol.js";
import { parseStrict } from "./strictJson.js";

/** How long /api/log waits for an event. Below the 30 seconds after which some proxies give up. */
export const WAIT_MS = 25_000;
const MAX_BODY = 2_000; // bytes; the largest command is far below
/** So much more of a body that is too long is read and dropped, so that its sender gets to see the answer. Then the connection is closed. */
const MAX_DROPPED = 1_000_000;

/** What one client, and all of them together, can take. docs/security.md says where each number comes from (D76). */
export const LIMITS = {
  connections: 1_000, // all together; `npm run serve` takes less if the process may not open so many files
  connectionsPerClient: 100, // a browser opens at most six to one address
  unanswered: 16, // requests on one connection that wait for their answer; browsers send the next one only after the last answer
  waiting: 1_000, // clients that wait for the next event
  waitingPerTrader: 10, // open windows of one trader
  waitingPerClient: 100,
  watching: 300, // without a name; traders have places of their own
  watchingPerClient: 20,
  requests: { burst: 1_000, perSecond: 500 } as Rate, // of one client, whatever they ask for
  joins: { burst: 20, perSecond: 1 / 6 } as Rate, // new names for one client
  signIns: { burst: 30, perSecond: 1 / 2 } as Rate, // passwords that one client sends
  guesses: { burst: 10, perSecond: 1 / 60 } as Rate, // wrong passwords for one name, from wherever they come
  hashing: { atOnce: 1, inLine: 16 }, // passwords that are hashed: each needs 32 MiB and keeps one processor busy for a while
  orders: { burst: 400, perSecond: 200 } as Rate, // commands that all traders together get into the log; each of them has less (src/server/market.ts)
  stops: { burst: 100, perSecond: 50 } as Rate, // the same for the ones that cancel all orders of a trader: they do not wait behind the orders
  bulk: { atOnce: 2, inLine: 64, perClient: 4 }, // answers with more than BULK old records
  headersMs: 10_000, // to send the headers of a request
  requestMs: 20_000, // to send all of it
  replyMs: 60_000, // to take the answer
};
export type Limits = typeof LIMITS;
/** An answer with more records than this waits in a line of its own: packing it is much more work than an order. */
const BULK = 200;
const JSON_TYPE = "application/json; charset=utf-8";
const METRICS_TYPE = "text/plain; version=0.0.4; charset=utf-8";
/** Every other address counts as "other": whoever makes up addresses must not make the metrics grow. */
const ROUTES: ReadonlySet<string> = new Set(["GET /", "GET /livez", "GET /readyz", "GET /metrics", "GET /api/status", "GET /api/log", "GET /api/state", "GET /api/names", "GET /api/market", "POST /api/join", "POST /api/register", "POST /api/login", "POST /api/password", "POST /api/revoke", "POST /api/alive", "POST /api/orders"]);

const STATUS: Record<Why, number> = {
  "bad request": 400,
  "not signed in": 401,
  "not allowed": 403,
  disabled: 403,
  "unknown order": 404,
  taken: 409,
  used: 409,
  "other log": 409,
  "too fast": 429,
  damaged: 503,
  full: 503,
  stopped: 503,
  "no leader": 503,
  "not confirmed": 503,
};

export type HttpOptions = {
  readonly market: Market;
  /** Where commands go. Default: into the market, at once. */
  readonly desk?: Desk;
  /** What this machine says about its cluster to everybody who asks for the status. */
  readonly cluster?: () => ClusterStatus;
  readonly page: string; // the web app
  readonly operatorKey: string;
  readonly onError: (e: unknown) => void; // something that must not happen, for example a disk that fails
  /** An old part of the log can't be read any more. The market itself goes on (D67). */
  readonly onDamage?: (what: string) => void;
  readonly waitMs?: number;
  readonly maxWaiting?: number;
  readonly limits?: Partial<Limits>;
  /**
   * The host names that this server answers to, in lower case. Without them a page of another site could reach a server on this computer
   * under a name of its own (DNS rebinding). Undefined: any name.
   */
  readonly names?: ReadonlySet<string>;
  /** Can everybody read the log, or only who has a name? The log says which orders came from the same trader. */
  readonly openLog?: boolean;
  /** Must every command have a ref? Then a copy of a request can never be a second command (D59). */
  readonly needsRef?: boolean;
  /** There is one proxy in front of this server, and the last address in x-forwarded-for is the one that it was called from. */
  readonly behindProxy?: boolean;
  /** For the budgets, in ms. */
  readonly now?: () => number;
  /** A request was refused because of a limit. */
  readonly onLimit?: (what: string) => void;
  /** Why this server can't take orders now; undefined if it can. Default: as long as the market is open. */
  readonly notReady?: () => string | undefined;
  /** The text for `GET /metrics`, and the key that is good for it and for nothing else. The operator's key is always good for it. */
  readonly metrics?: { readonly text: () => string; readonly key: string | undefined };
  /** An answer is on its way: to which request, with which status, and how long it has taken. */
  readonly onAnswer?: (route: string, status: number, ms: number) => void;
  readonly onConnection?: (by: 1 | -1) => void;
  /** A request of this trader has come. */
  readonly onHeard?: (who: ParticipantId) => void;
  /** What everybody may see (D96). Undefined: nothing but the status. */
  readonly publicData?: Pick<PublicFeed, "read" | "news" | "watchers">;
  /** Who gets a new name (D95). Default: everybody who comes. */
  readonly newNames?: NewNames;
  /** Somebody has sent a password for a name, and it was right or wrong. */
  readonly onPassword?: (isRight: boolean) => void;
};

/** In a thread of its own, so that nobody waits while an old part of the log is packed for somebody who needs all of it. */
const pack = promisify(gzip);

type Reply = { readonly status: number; readonly body: object; readonly sent?: () => void; readonly again?: boolean }; // `sent` is called when the answer is packed and on its way; `again`: the same object will be asked for again
const NOTHING: Reply = { status: 200, body: {} }; // for somebody who has gone
const no = (why: Why, error: string): Reply => ({ status: STATUS[why], body: { why, error } });
const reply = <T extends object>(a: Answer<T>): Reply => (a.ok ? { status: 200, body: a.value } : no(a.why, a.error));

/** Who is asking. This says nothing yet about what he may do. */
type Caller = {
  readonly trader: ParticipantId | undefined; // proved by a token
  readonly operator: boolean; // proved by the key
  readonly token: string | undefined;
};

export function createMarketServer(o: HttpOptions): Server {
  const { market, now = () => performance.now(), openLog = true, needsRef = false } = o;
  const desk = o.desk ?? deskOf(market);
  const limits: Limits = { ...LIMITS, ...(o.maxWaiting === undefined ? {} : { waiting: o.maxWaiting }), ...o.limits };
  const page = { plain: Buffer.from(o.page), small: gzipSync(o.page), headers: pageHeaders(o.page) };
  const requests = new Budgets(limits.requests, now);
  const joins = new Budgets(limits.joins, now);
  const passwords = { of: new Budgets(limits.signIns, now), wrong: new Budgets(limits.guesses, now), line: new Queue(limits.hashing.atOnce, limits.hashing.inLine) };
  const newNames = o.newNames ?? "open";
  const forAll = { orders: new Budgets(limits.orders, now, 1), stops: new Budgets(limits.stops, now, 1), nothing: undefined };
  const watching = new Places(limits.watchingPerClient);
  const waitingOf = { trader: new Places(limits.waitingPerTrader), client: new Places(limits.waitingPerClient) };
  const bulk = { line: new Queue(limits.bulk.atOnce, limits.bulk.inLine), client: new Places(limits.bulk.perClient) };

  const packed = new WeakMap<object, { readonly text: Buffer; readonly small: Buffer }>();

  const refuse = (why: "full" | "too fast", error: string): Reply => {
    o.onLimit?.(error);
    return no(why, error);
  };

  /**
   * To be called when everything has arrived that the request brings with it. Its body can take a while, and in that time the operator may
   * have made the sender's tokens worthless (B48).
   */
  const caller = (req: IncomingMessage): Caller => {
    const token = /^Bearer ([\w.-]{1,200})$/.exec(req.headers.authorization ?? "")?.[1];
    return { token, trader: market.who(token), operator: hasKey(req) };
  };
  const hasKey = (req: IncomingMessage): boolean => {
    const key = req.headers["x-operator"];
    return typeof key === "string" && same(key, o.operatorKey);
  };

  /**
   * For programs that watch the server. They call it by its address and not by its name, so this comes before the host name is looked at. What the first
   * two say is no secret, and no page can send the key of the third one.
   */
  const watched = (req: IncomingMessage, path: string): Reply | { readonly text: string } | undefined => {
    if (req.method !== "GET" && req.method !== "HEAD") return undefined;
    if (path === "/livez") return { status: 200, body: { ok: true } };
    if (path === "/readyz") {
      const why = o.notReady === undefined ? (market.isOpen() ? undefined : "the market is closed") : o.notReady();
      return why === undefined ? { status: 200, body: { ready: true } } : { status: 503, body: { ready: false, why } };
    }
    if (path !== "/metrics" || o.metrics === undefined) return undefined;
    const given = /^Bearer ([\w-]{1,200})$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const isRight = o.metrics.key !== undefined && same(given, o.metrics.key);
    return isRight || hasKey(req) ? { text: o.metrics.text() } : no("not allowed", "this needs the key for the metrics, or the operator's");
  };

  const answer = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<Reply> => {
    const client = clientOf(addressOf(req, o.behindProxy === true)); // the address, or the network of it
    // The operator has to get through also when a program at his own address sends without a pause (B49). A wrong key helps nobody.
    if (!hasKey(req) && !requests.take(client)) return refuse("too fast", "too many requests from this address");
    // Here and not where a token is looked at again: that can be much later, when he may be gone.
    if (o.onHeard !== undefined) {
      const { trader } = caller(req);
      if (trader !== undefined) o.onHeard(trader);
    }
    switch (`${req.method} ${url.pathname}`) {
      case "GET /api/status": {
        const halted = market.haltedAt();
        const status: StatusReply = { market: "sequitur", last: market.last(), online: market.online(), phase: market.phase(), halted: halted === 0 ? null : halted, accounts: { newNames, passwords: mayHavePassword(req) }, ...(o.cluster === undefined ? {} : { cluster: o.cluster() }) };
        return { status: 200, body: status };
      }
      case "GET /api/log":
        return log(req, res, url, client, caller(req).trader);
      case "GET /api/state": {
        if (!openLog && caller(req).trader === undefined) return no("not signed in", ONLY_TRADERS);
        if (url.search !== "") return no("bad request", "this address has no fields");
        return (await inBulkLine(res, client, () => ({ status: 200, body: market.startState(), again: true }))) ?? refuse("full", "too many clients are loading the log");
      }
      case "GET /api/names": {
        if (!hasKey(req)) return no("not allowed", "only the operator of this server can see the names");
        if (url.search !== "") return no("bad request", "this address has no fields");
        return { status: 200, body: { traders: market.pseudonyms() } satisfies NamesReply };
      }
      case "GET /api/market":
        return publicData(res, url, client);
      case "POST /api/join": {
        const body = await readJson(req, res);
        if (!body.ok) return reply(body);
        const { name, token } = fields(body.value);
        // Coming back is not limited: whoever has a good token can't take a name from anybody.
        if (!market.isBack(name, token) && !joins.take(client)) return refuse("too fast", "too many new names from this address; try again in a minute");
        return reply(await desk.join(name, token, newNames === "open" || hasKey(req)));
      }
      case "POST /api/register":
      case "POST /api/login":
      case "POST /api/password": {
        const body = await readJson(req, res);
        if (!body.ok) return reply(body);
        if (!mayHavePassword(req)) return no("not allowed", "a password is only taken over https, or on the computer of the server: here others could read it on its way");
        const f = fields(body.value);
        if (url.pathname === "/api/register") return register(client, hasKey(req), f["name"], f["password"]);
        if (url.pathname === "/api/login") return login(client, f["name"], f["password"]);
        return setPassword(req, client, f["password"], f["newPassword"]);
      }
      case "POST /api/revoke": {
        const body = await readJson(req, res);
        if (!body.ok) return reply(body);
        return revoke(caller(req), fields(body.value)["name"]);
      }
      case "POST /api/alive": {
        const body = await readJson(req, res);
        if (!body.ok) return reply(body);
        return alive(caller(req), body.value);
      }
      case "POST /api/orders": {
        const body = await readJson(req, res);
        if (!body.ok) return reply(body);
        return order(res, url, client, caller(req), body.value);
      }
      default:
        return { status: 404, body: { why: "bad request", error: "there is nothing at this address, or not with this method" } };
    }
  };

  const log = async (req: IncomingMessage, res: ServerResponse, url: URL, client: string, trader: ParticipantId | undefined): Promise<Reply> => {
    const from = cursor(url);
    if (from === undefined) return no("bad request", "after must be a whole number, and crc the checksum of that event");
    if (trader === undefined && !openLog) return no("not signed in", ONLY_TRADERS);
    if (trader !== undefined) market.see(trader);
    const read = (): object => {
      const timer = trader === undefined ? undefined : market.timers().get(trader);
      return { ...market.read(from), ...(timer === undefined ? {} : { cancelAfter: timer }) };
    };
    if (!market.knows(from)) return no("other log", "this server has another log: start again from 0");
    if (isFar(from)) {
      return (await inBulkLine(res, client, () => ({ status: 200, body: read() }))) ?? refuse("full", "too many clients are loading the log");
    }
    if (market.waiting() >= limits.waiting) return refuse("full", "too many clients are waiting");
    const known = url.searchParams.get("online");
    if (known === null || known === String(market.online())) {
      const places = [trader === undefined ? () => {} : waitingOf.trader.take(trader), waitingOf.client.take(client)];
      const giveBack = () => places.forEach((place) => place?.());
      if (places.includes(undefined)) {
        giveBack();
        return refuse("full", places[0] === undefined ? "this trader has too many open windows" : "too many clients at this address are waiting");
      }
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      await market.news(from.after, AbortSignal.any([gone.signal, AbortSignal.timeout(o.waitMs ?? WAIT_MS)])).finally(giveBack);
      // His token may have become worthless while he waited.
      if (trader !== undefined && caller(req).trader === undefined) return no("not signed in", NEEDS_TOKEN);
    }
    return { status: 200, body: read() };
  };

  /** The same for everybody, with a token or without one. */
  const publicData = async (res: ServerResponse, url: URL, client: string): Promise<Reply> => {
    if (o.publicData === undefined) return no("not allowed", "the operator of this server does not show the market to everybody");
    const after = url.searchParams.get("after");
    if ([...url.searchParams.keys()].join() !== (after === null ? "" : "after")) return no("bad request", "the only field of this address is after");
    if (after === o.publicData.read().at) {
      const giveBack = o.publicData.watchers() < limits.watching ? watching.take(client) : undefined;
      if (giveBack === undefined) return refuse("full", "too many clients are watching");
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      await o.publicData.news(after, AbortSignal.any([gone.signal, AbortSignal.timeout(o.waitMs ?? WAIT_MS)])).finally(giveBack);
    }
    return { status: 200, body: o.publicData.read(), again: true };
  };

  const isFar = (from: Cursor): boolean => market.last() - from.after > BULK;

  /**
   * A long piece of the old log. Whoever wants the whole log asks for one after the other, so a few places are enough. The place in line is
   * for the work of this process and ends when the answer is packed; the place of the client ends when he has taken it.
   */
  const inBulkLine = async (res: ServerResponse, client: string, read: () => Reply): Promise<Reply | undefined> => {
    const giveBack = bulk.client.take(client);
    if (giveBack === undefined) return undefined;
    if (res.destroyed) giveBack();
    else res.once("close", giveBack);
    const sent = await bulk.line.enter();
    if (sent === undefined) return undefined;
    try {
      return { ...(res.destroyed ? NOTHING : read()), sent };
    } catch (e) {
      sent();
      throw e;
    }
  };

  const revoke = async ({ trader, operator, token }: Caller, name: unknown): Promise<Reply> => {
    if (trader === undefined) return no("not signed in", NEEDS_TOKEN);
    if (name === undefined) return market.mayAct(trader) ? reply(await desk.revoke(trader, { token, operator })) : refuse("too fast", "try again in a moment");
    if (!operator) return no("not allowed", "only the operator of this server can do this for somebody else");
    const other = participantId(typeof name === "string" ? name : "");
    return other.ok ? reply(await desk.revoke(other.value, { token, operator })) : no("bad request", other.error);
  };

  // ---------- passwords (src/server/passwords.ts, D95) ----------

  /** Not over a line that others can listen to: people use the same password in many places. */
  const mayHavePassword = (req: IncomingMessage): boolean => o.behindProxy === true || isHere(req.socket.remoteAddress ?? "");
  const hashed = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    const leave = await passwords.line.enter();
    if (leave === undefined) return undefined;
    return work().finally(leave);
  };
  const tooMany = (): Reply => refuse("full", "too many people send a password at this moment");

  const register = async (client: string, operator: boolean, name: unknown, password: unknown): Promise<Reply> => {
    if (newNames === "operator" && !operator) return no("not allowed", "only the operator gives out new names on this server");
    const p = participantId(typeof name === "string" ? name : "");
    if (!p.ok) return no("bad request", p.error);
    const problem = problemWith(password, p.value);
    if (problem !== undefined) return no("bad request", problem);
    if (!operator && !joins.take(client)) return refuse("too fast", "too many new names from this address; try again in a minute");
    const record = await hashed(() => recordOf(password as string));
    return record === undefined ? tooMany() : reply(await desk.register(p.value, record));
  };

  const login = async (client: string, name: unknown, password: unknown): Promise<Reply> => {
    const p = participantId(typeof name === "string" ? name : "");
    if (!p.ok || typeof password !== "string") return no("bad request", "send a name and a password");
    // The same answer for a name that nobody has, and after the same time.
    return (await isWrong(client, p.value, password, no("not signed in", "this name and this password do not belong together"))) ?? { status: 200, body: market.signIn(p.value) };
  };

  const setPassword = async (req: IncomingMessage, client: string, password: unknown, newPassword: unknown): Promise<Reply> => {
    const { trader, operator, token } = caller(req);
    if (trader === undefined) return no("not signed in", NEEDS_TOKEN);
    const name = market.nameOf(trader);
    const problem = problemWith(newPassword, name);
    if (problem !== undefined) return no("bad request", problem);
    // A token can be stolen, or a screen left open. With a token alone nobody can take the name away for good.
    if (market.passwordOf(name) !== undefined) {
      if (typeof password !== "string") return no("bad request", "send the password that you have now, too");
      const wrong = await isWrong(client, name, password, no("not allowed", "this is not the password that you have now"));
      if (wrong !== undefined) return wrong;
    } else if (!passwords.of.take(client)) return refuse("too fast", TOO_MANY_TRIES);
    const record = await hashed(() => recordOf(newPassword as string));
    if (record === undefined) return tooMany();
    if (caller(req).trader !== trader) return no("not signed in", NEEDS_TOKEN); // his tokens were taken back in the meantime (B48)
    return reply(await desk.setPassword(trader, record, { token, operator }));
  };

  /** Undefined if this is the password of this name, and otherwise the answer. */
  const isWrong = async (client: string, name: string, password: string, answer: Reply): Promise<Reply | undefined> => {
    if (!passwords.of.take(client)) return refuse("too fast", TOO_MANY_TRIES);
    const record = market.passwordOf(name);
    const key = name.toLowerCase();
    // Whoever is signed in stays signed in, so nobody can lock him out of a page that he has open.
    if (record !== undefined && !passwords.wrong.take(key)) return refuse("too fast", "too many wrong passwords for this name; try again in a few minutes");
    const isRight = await hashed(() => matches(password, record));
    if (isRight !== false && record !== undefined) passwords.wrong.giveBack(key);
    if (isRight === undefined) return tooMany();
    o.onPassword?.(isRight);
    return isRight && market.passwordOf(name) === record ? undefined : answer; // it can have become another one while it was checked
  };

  const alive = async ({ trader, operator, token }: Caller, body: unknown): Promise<Reply> => {
    if (trader === undefined) return no("not signed in", NEEDS_TOKEN);
    // Whoever has written it wrong would think that his orders are looked after.
    const { cancelAfter, ...rest } = fields(body);
    if (Object.keys(rest).length > 0) return no("bad request", `unexpected field(s): ${Object.keys(rest).join(", ")}`);
    if (cancelAfter === undefined || cancelAfter === market.cancelAfter(trader).cancelAfter) return { status: 200, body: market.cancelAfter(trader) };
    if (!isTime(cancelAfter)) return no("bad request", `cancelAfter is a whole number of seconds from ${LEAST_S} to ${MOST_S}, or 0 for never`);
    return market.mayAct(trader) ? reply(await desk.cancelAfter(trader, cancelAfter, { token, operator })) : refuse("too fast", "try again in a moment");
  };

  const order = async (res: ServerResponse, url: URL, client: string, { trader, operator, token }: Caller, body: unknown): Promise<Reply> => {
    if (trader === undefined) return no("not signed in", NEEDS_TOKEN);
    if (needsRef && fields(body)["ref"] === undefined) return no("bad request", "this server wants a ref with every command, so that no command counts twice");
    const limit = forAll[countsFor(body, operator)];
    if (limit?.take("all") === false) return refuse("too fast", "this server gets too many commands");
    const last = market.last();
    const r = await desk.submit(trader, body, { token, operator });
    // The limit is for what is written down, so neither for what is refused nor for a command that is in the log already. Otherwise one program
    // that sends without a pause would use it up for everybody (B47).
    const isNew = r.ok ? r.value > last : r.why === "not confirmed";
    if (!isNew) limit?.giveBack("all");
    if (!r.ok) return no(r.why, r.error);
    const answer = market.answerTo(r.value);
    const done = { seq: r.value, ...(answer === undefined ? {} : { answer }) };
    // The command is in the log now. A client that does not say where it is, or is wrong about it, only gets the seq.
    const from = url.searchParams.has("after") ? cursor(url) : undefined;
    const withoutNews = (): Reply => ({ status: 200, body: { ...done, lines: [], last: market.last(), online: market.online() } });
    const read = (): Reply => {
      const news = readable(() => (from === undefined ? undefined : market.read(from)));
      return news === undefined ? withoutNews() : { status: 200, body: { ...done, ...news } };
    };
    return from !== undefined && isFar(from) ? ((await inBulkLine(res, client, read)) ?? withoutNews()) : read();
  };

  /** The same for a sender whose command is in the log: that he has to know, also if an old part of the log can't be read. */
  const readable = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch (e) {
      if (!(e instanceof DamagedHistoryError)) throw e;
      o.onDamage?.(e.message);
      return undefined;
    }
  };

  const server = createServer({ headersTimeout: limits.headersMs, requestTimeout: limits.requestMs, connectionsCheckingInterval: 2_000, maxHeaderSize: 8_192 }, (req, res) => {
    if (!isInTurn(req.socket, res, limits.unanswered)) return;
    // A client that does not take its answer must not keep it in our memory for ever.
    const slow = setTimeout(() => req.socket.destroy(), limits.replyMs + (o.waitMs ?? WAIT_MS));
    res.once("close", () => clearTimeout(slow));
    const url = URL.parse(String(req.url), "http://localhost");
    const begun = performance.now();
    if (o.onAnswer !== undefined) {
      const route = `${req.method} ${url?.pathname}`;
      res.once("finish", () => o.onAnswer?.(ROUTES.has(route) ? route : "other", res.statusCode, performance.now() - begun));
    }
    const forWatching = url === null ? undefined : watched(req, url.pathname);
    if (forWatching !== undefined) {
      const isText = "text" in forWatching;
      send(req, res, isText ? 200 : forWatching.status, isText ? METRICS_TYPE : JSON_TYPE, Buffer.from(isText ? forWatching.text : JSON.stringify(forWatching.body)), undefined);
      return;
    }
    const refused = refusal(req, o.names);
    if (url === null || refused !== undefined) {
      const { status, body } = refused ?? no("bad request", "this is not an address");
      send(req, res, status, JSON_TYPE, Buffer.from(JSON.stringify(body)), undefined);
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") {
      send(req, res, 200, "text/html; charset=utf-8", page.plain, page.small, page.headers);
      return;
    }
    answer(req, res, url)
      .catch((e: unknown): Reply => {
        if (e instanceof DamagedHistoryError) {
          o.onDamage?.(e.message);
          return no("damaged", "an old part of the server's log can't be read any more");
        }
        o.onError(e);
        return { status: 500, body: { why: "stopped", error: "something went wrong on the server" } };
      })
      .then(async (r) => {
        try {
          const known = r.again === true ? packed.get(r.body) : undefined;
          const text = known?.text ?? Buffer.from(JSON.stringify(r.body));
          const later: Record<string, string> = r.status === 429 || r.status === 503 ? { "retry-after": "1" } : {};
          const small = known?.small ?? (text.length > 1_000 && wantsZip(req) ? await pack(text) : undefined);
          if (r.again === true && small !== undefined) packed.set(r.body, { text, small });
          send(req, res, r.status, JSON_TYPE, text, small, later);
        } finally {
          r.sent?.();
        }
      })
      .catch(o.onError);
  });
  server.keepAliveTimeout = 65_000; // longer than the ones of usual proxies, so that they never write to a closed connection
  server.maxConnections = limits.connections; // Node closes every further one at once
  const connections = new Places(limits.connectionsPerClient);
  server.on("connection", (socket) => {
    o.onConnection?.(1);
    socket.once("close", () => o.onConnection?.(-1));
    if (o.behindProxy === true) return; // then all of them come from the proxy
    const giveBack = connections.take(clientOf(socket.remoteAddress ?? ""));
    if (giveBack === undefined) {
      o.onLimit?.("too many connections from one address");
      socket.destroy();
    } else socket.once("close", giveBack);
  });
  server.on("drop", () => o.onLimit?.("too many connections"));
  return server;
}

const ONLY_TRADERS = "only traders can read the log of this market: take a name first";
const NEEDS_TOKEN = "send the token that /api/join gave you";
const TOO_MANY_TRIES = "too many passwords from this address; try again in a minute";
const fields = (x: unknown): { readonly [name: string]: unknown } => Object(x) as { [name: string]: unknown };

/** Has this request come from the server's own computer? */
const isHere = (address: string): boolean => /^(::1|(::ffff:)?127(\.\d{1,3}){3})$/.test(address);

function addressOf(req: IncomingMessage, behindProxy: boolean): string {
  const said = behindProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)?.trim() : "";
  return said === undefined || said === "" ? (req.socket.remoteAddress ?? "") : said;
}

/** Counts the requests of a connection that have no answer yet. With too many of them it is closed. */
const unanswered = new WeakMap<Socket, number>();
function isInTurn(socket: Socket, res: ServerResponse, most: number): boolean {
  const n = (unanswered.get(socket) ?? 0) + 1;
  unanswered.set(socket, n);
  res.once("close", () => unanswered.set(socket, (unanswered.get(socket) as number) - 1));
  if (n <= most) return true;
  socket.destroy();
  return false;
}

/** Why a request is not looked at any further, or undefined. */
function refusal(req: IncomingMessage, names: ReadonlySet<string> | undefined): Reply | undefined {
  const host = hostname(req.headers.host);
  if (names !== undefined && (host === undefined || !names.has(host))) {
    return no("not allowed", "this server is not known under this name. Its operator can add it: npm run serve -- --name <name>");
  }
  if (req.method === "GET" || req.method === "HEAD") return undefined; // they change nothing, and no other site can read the answer
  // A browser says which page a request comes from. Other programs do not, and they have no user who could be fooled.
  const { origin } = req.headers;
  const page = origin === undefined ? host : hostname(origin.replace(/^https?:\/\//, ""));
  // Some proxies ask us under a name of ours, but not under the one that the page has.
  const isOurs = page !== undefined && (page === host || names?.has(page) === true);
  const isForeign = req.headers["sec-fetch-site"] === "cross-site" || (origin !== undefined && !isOurs);
  return isForeign ? no("not allowed", "this request comes from the page of another site") : undefined;
}

/** The name in "name:port", in lower case; undefined if this is nothing like that. */
function hostname(host: string | undefined): string | undefined {
  if (host === undefined || !/^[\w.-]+(:\d{1,5})?$|^\[[0-9a-f:.]+\](:\d{1,5})?$/i.test(host)) return undefined;
  return host.replace(/:\d+$/, "").toLowerCase();
}

/**
 * What the page may do in a browser: run only the scripts that are in it now (named by their hash), talk only to this server, and not
 * be shown inside another page. So a text that got into the page by a mistake could not become a program, and a token could
 * not be sent anywhere else.
 */
export function pageHeaders(page: string): Record<string, string> {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash("sha256").update(m[1] as string).digest("base64")}'`);
  const policy = {
    "default-src": "'none'",
    "script-src": scripts.length === 0 ? "'none'" : scripts.join(" "),
    "style-src": "'unsafe-inline' https://fonts.googleapis.com",
    "font-src": "https://fonts.gstatic.com",
    "img-src": "'self' data:",
    "connect-src": "'self'",
    "base-uri": "'none'",
    "form-action": "'none'",
    "frame-ancestors": "'none'",
  };
  return {
    "content-security-policy": Object.entries(policy).map(([what, from]) => `${what} ${from}`).join("; "),
    "x-frame-options": "DENY", // for browsers that do not know frame-ancestors
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  };
}

const wantsZip = (req: IncomingMessage): boolean => /\bgzip\b/.test(String(req.headers["accept-encoding"]));

function send(req: IncomingMessage, res: ServerResponse, status: number, type: string, plain: Buffer, small: Buffer | undefined, more: Record<string, string> = {}): void {
  const zip = small !== undefined && wantsZip(req);
  const body = zip ? small : plain;
  res.writeHead(status, {
    "content-type": type,
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    vary: "accept-encoding",
    ...more,
    ...(zip ? { "content-encoding": "gzip" } : {}),
  });
  res.end(body);
}

/** The place in the log that a client names; without `after` it is the start. Undefined if it makes no sense, or can be read in two ways. */
function cursor(url: URL): Cursor | undefined {
  const names = [...url.searchParams.keys()];
  if (new Set(names).size !== names.length || !names.every((name) => ["after", "crc", "online"].includes(name))) return undefined;
  const after = url.searchParams.get("after") ?? "0";
  const crc = url.searchParams.get("crc") ?? "";
  return /^\d{1,15}$/.test(after) && /^([0-9a-f]{8})?$/.test(crc) ? { after: Number(after), crc } : undefined;
}

/** The body as JSON. */
async function readJson(req: IncomingMessage, res: ServerResponse): Promise<Answer<unknown>> {
  const bad = (error: string): Answer<never> => ({ ok: false, why: "bad request", error });
  // Only a page of this server may send this type without the browser asking first, so no other site can send orders.
  if (!/^application\/json\b/.test(String(req.headers["content-type"]))) return bad("content-type must be application/json");
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of req as AsyncIterable<Buffer>) {
      size += part.length;
      if (size <= MAX_BODY) parts.push(part); // the rest is read and dropped, so that the client gets to see the answer
      if (size > MAX_BODY + MAX_DROPPED) break; // which also closes the connection
    }
  } catch {
    return bad("the request ended too early"); // the client has gone; that is not an error of the server
  }
  if (size > MAX_BODY) {
    if (size > MAX_BODY + MAX_DROPPED) res.setHeader("connection", "close");
    return bad(`a request has at most ${MAX_BODY} bytes`);
  }
  const value = parseStrict(Buffer.concat(parts));
  return value.ok ? value : bad(value.error);
}
