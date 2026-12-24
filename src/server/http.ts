// HTTP IN FRONT OF THE SHARED MARKET (D58). Uses only node:http. Everything is JSON, except the page:
//
//   GET  /                                  the web app, one HTML file
//   GET  /api/status                        -> {"market":"sequitur","last":123,"online":2}
//   POST /api/join    {"name":"Vikram"}     -> {"participant":"Vikram","token":"..."}   with "token": come back to a name
//   GET  /api/log?after=120&crc=cbf43926    -> {"lines":["{\"v\":3,\"seq\":121,...}",...],"last":123,"online":2,"check":{...}}
//   POST /api/orders?after=120&crc=cbf43926 -> the same and "seq", the place of this command in the log
//        {"type":"NewLimit","side":"Buy","price":100,"qty":5}   {"type":"Cancel","orderId":7}   (fields as in the log)
//        With "ref":"k7Qz", a number of the sender's own, the same command can be sent again if the answer got lost: it is
//        in the log only once, and the answer has the seq of the first one (D59).
//
// `after` and `crc` name the last event that the client has; /api/log answers at once if there are newer ones, and
// otherwise waits for the next one, up to WAIT_MS. So a client that asks again and again sees every event exactly once,
// in order, whatever happens to its connection. With `&online=2` the client also says how many traders it knows of; if
// that is not right any more, the answer comes at once, too. A refusal is {"why":"...","error":"..."} with a status of
// 400 or more.
// `authorization: Bearer <token>` says who sends an order, `x-operator` holds the operator's key.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { promisify } from "node:util";
import { gzip, gzipSync } from "node:zlib";
import type { ParticipantId } from "../domain/types.js";
import { DamagedHistoryError } from "./history.js";
import type { Answer, Market } from "./market.js";
import { same } from "./names.js";
import type { Cursor, StatusReply, Why } from "./protocol.js";

/** How long /api/log waits for an event. Below the 30 seconds after which some proxies give up. */
export const WAIT_MS = 25_000;
const MAX_BODY = 2_000; // bytes; the largest command is far below
const MAX_WAITING = 1_000; // clients
const JSON_TYPE = "application/json; charset=utf-8";

const STATUS: Record<Why, number> = {
  "bad request": 400,
  "not signed in": 401,
  "not allowed": 403,
  "unknown order": 404,
  taken: 409,
  used: 409,
  "other log": 409,
  "too fast": 429,
  damaged: 503,
  full: 503,
  stopped: 503,
};

export type HttpOptions = {
  readonly market: Market;
  readonly page: string; // the web app
  readonly operatorKey: string;
  readonly onError: (e: unknown) => void; // something that must not happen, for example a disk that fails
  /** An old part of the log can't be read any more. The market itself goes on (D67). */
  readonly onDamage?: (what: string) => void;
  readonly waitMs?: number;
  readonly maxWaiting?: number;
};

/** In a thread of its own, so that nobody waits while an old part of the log is packed for somebody who needs all of it. */
const pack = promisify(gzip);

type Reply = { readonly status: number; readonly body: object };
const no = (why: Why, error: string): Reply => ({ status: STATUS[why], body: { why, error } });
const reply = <T extends object>(a: Answer<T>): Reply => (a.ok ? { status: 200, body: a.value } : no(a.why, a.error));

export function createMarketServer(o: HttpOptions): Server {
  const { market } = o;
  const page = { plain: Buffer.from(o.page), small: gzipSync(o.page) };

  const answer = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<Reply> => {
    const who = market.who(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]);
    switch (`${req.method} ${url.pathname}`) {
      case "GET /api/status": {
        const status: StatusReply = { market: "sequitur", last: market.last(), online: market.online() };
        return { status: 200, body: status };
      }
      case "GET /api/log": {
        const from = cursor(url);
        if (from === undefined) return no("bad request", "after must be a whole number, and crc the checksum of that event");
        if (who !== undefined) market.see(who);
        if (!market.knows(from)) return no("other log", "this server has another log: start again from 0");
        if (market.waiting() >= (o.maxWaiting ?? MAX_WAITING)) return no("full", "too many clients are waiting");
        const known = url.searchParams.get("online");
        if (known === null || known === String(market.online())) {
          const gone = new AbortController();
          res.once("close", () => gone.abort());
          await market.news(from.after, AbortSignal.any([gone.signal, AbortSignal.timeout(o.waitMs ?? WAIT_MS)]));
        }
        return { status: 200, body: market.read(from) as object };
      }
      case "POST /api/join": {
        const body = await readJson(req);
        if (!body.ok) return reply(body);
        const { name, token } = Object(body.value) as { name?: unknown; token?: unknown };
        return reply(market.join(name, token));
      }
      case "POST /api/orders": {
        const body = await readJson(req);
        if (!body.ok) return reply(body);
        return who === undefined ? no("not signed in", "send the token that /api/join gave you") : order(req, url, who, body.value);
      }
      default:
        return { status: 404, body: { why: "bad request", error: `there is no ${req.method} ${url.pathname}` } };
    }
  };

  const order = (req: IncomingMessage, url: URL, who: ParticipantId, body: unknown): Reply => {
    const key = req.headers["x-operator"];
    const r = market.submit(who, body, typeof key === "string" && same(key, o.operatorKey));
    if (!r.ok) return no(r.why, r.error);
    // The command is in the log now. A client that does not say where it is, or is wrong about it, only gets the seq.
    const from = url.searchParams.has("after") ? cursor(url) : undefined;
    const news = (from === undefined ? undefined : readable(() => market.read(from))) ?? { lines: [], last: market.last(), online: market.online() };
    return { status: 200, body: { seq: r.value, ...news } };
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

  const server = createServer((req, res) => {
    const url = URL.parse(String(req.url), "http://localhost");
    if (url === null) {
      const { status, body } = no("bad request", "this is not an address");
      send(req, res, status, JSON_TYPE, Buffer.from(JSON.stringify(body)), undefined);
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") {
      send(req, res, 200, "text/html; charset=utf-8", page.plain, page.small);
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
        const text = Buffer.from(JSON.stringify(r.body));
        send(req, res, r.status, JSON_TYPE, text, text.length > 1_000 && wantsZip(req) ? await pack(text) : undefined);
      })
      .catch(o.onError);
  });
  server.keepAliveTimeout = 65_000; // longer than the ones of usual proxies, so that they never write to a closed connection
  return server;
}

const wantsZip = (req: IncomingMessage): boolean => /\bgzip\b/.test(String(req.headers["accept-encoding"]));

function send(req: IncomingMessage, res: ServerResponse, status: number, type: string, plain: Buffer, small: Buffer | undefined): void {
  const zip = small !== undefined && wantsZip(req);
  const body = zip ? small : plain;
  res.writeHead(status, {
    "content-type": type,
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    vary: "accept-encoding",
    ...(zip ? { "content-encoding": "gzip" } : {}),
  });
  res.end(body);
}

/** The place in the log that a client names; without `after` it is the start. Undefined if it makes no sense. */
function cursor(url: URL): Cursor | undefined {
  const after = url.searchParams.get("after") ?? "0";
  const crc = url.searchParams.get("crc") ?? "";
  return /^\d{1,15}$/.test(after) && /^([0-9a-f]{8})?$/.test(crc) ? { after: Number(after), crc } : undefined;
}

/** The body as JSON. */
async function readJson(req: IncomingMessage): Promise<Answer<unknown>> {
  const bad = (error: string): Answer<never> => ({ ok: false, why: "bad request", error });
  // Only a page of this server may send this type without the browser asking first, so no other site can send orders.
  if (!/^application\/json\b/.test(String(req.headers["content-type"]))) return bad("content-type must be application/json");
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of req as AsyncIterable<Buffer>) {
      size += part.length;
      if (size <= MAX_BODY) parts.push(part); // the rest is read and dropped, so that the client gets to see the answer
    }
  } catch {
    return bad("the request ended too early"); // the client has gone; that is not an error of the server
  }
  if (size > MAX_BODY) return bad(`a request has at most ${MAX_BODY} bytes`);
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(parts).toString("utf8")) };
  } catch {
    return bad("the body is not JSON");
  }
}
