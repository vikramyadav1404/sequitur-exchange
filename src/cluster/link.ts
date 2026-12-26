// FROM MACHINE TO MACHINE (D85): HTTPS with keys that both sides have (TLS-PSK) in place of certificates. The handshake only works if both know the
// key of this pair, so each side knows who the other one is before anything is said, and nobody in between can read, change or repeat a message.
// The keys of the connection are new every time (ECDHE), so a stolen key does not open what was recorded before.
//
// Node only has this for TLS 1.2. A connection is never resumed: every new one has to show its key.

import { constants, createHmac } from "node:crypto";
import { Agent, createServer, request, type AgentOptions, type Server } from "node:https";
import type { IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";
import type { ClusterConfig, Who } from "./config.js";
import type { NodeNr } from "./member.js";

const TLS = {
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.2",
  ciphers: "ECDHE-PSK-CHACHA20-POLY1305",
  secureOptions: constants.SSL_OP_NO_TICKET | constants.SSL_OP_NO_RENEGOTIATION,
} as const;
/** The longest message. A piece of the log has at most 2000 events. */
export const MAX_MESSAGE = 4_000_000;
/** Only three machines and an operator connect here, and each machine opens only so many connections to another one. */
const CONNECTIONS = 64;
/**
 * A command that is handed on waits for its confirmation, and a confirmation needs the questions of the followers. So neither may wait for the
 * other: they have connections of their own. What is too much waits until one of them is free.
 */
const SOCKETS = { questions: 4, commands: 24 } as const;

/** For example "c-1a2b/2.90ab12cd": machine 2 of this cluster, with this one of the keys that it shares with whoever is asked. */
const identity = (cluster: string, who: Who, key: string): string => `${cluster}/${who}.${key}`;

export type Answerer = (from: Who, path: string, body: unknown, gone: AbortSignal) => Promise<unknown>;

/** Listen for the others. `refused` hears of everybody who could not prove who he is. */
export function listenForPeers(config: ClusterConfig, answer: Answerer, refused: (why: string) => void): Server {
  const who = new WeakMap<object, Who>();
  const server = createServer(
    {
      ...TLS,
      handshakeTimeout: 5_000,
      requestTimeout: 30_000,
      headersTimeout: 10_000,
      pskCallback: (socket, given) => {
        for (const [name, keys] of Object.entries(config.keys) as [string, readonly string[]][]) {
          // The other side says which key it uses, because the lists may be in another order while keys are being changed.
          const k = keys.findIndex((key) => given === identity(config.cluster, asWho(name), nameOf(key)));
          if (k === -1) continue;
          who.set(socket, asWho(name));
          return Buffer.from(keys[k] as string, "hex");
        }
        return null;
      },
    },
    (req, res) => {
      const from = who.get(req.socket);
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      const send = (status: number, body: unknown): void => {
        const text = JSON.stringify(body);
        res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
      };
      if (from === undefined || req.method !== "POST") return void req.socket.destroy();
      readAll(req)
        .then((text) => answer(from, String(req.url), JSON.parse(text), gone.signal))
        .then((body) => send(200, body))
        .catch((e: unknown) => {
          if (gone.signal.aborted) return;
          send(400, { error: String((e as Error).message) });
        });
    },
  );
  server.maxConnections = CONNECTIONS;
  server.keepAliveTimeout = 60_000;
  server.on("tlsClientError", (e: NodeJS.ErrnoException, socket: TLSSocket) => refused(`${socket.remoteAddress ?? "somebody"}: ${e.code ?? e.message}`));
  return server;
}

const asWho = (name: string): Who => (name === "operator" ? name : (Number(name) as NodeNr));
/** Which key it is, without saying anything else about it. */
const nameOf = (key: string): string => createHmac("sha256", Buffer.from(key, "hex")).update("which key is this").digest("hex").slice(0, 8);

function readAll(req: IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (d: Buffer) => {
      size += d.length;
      if (size > MAX_MESSAGE) {
        req.destroy();
        return fail(new Error("the message is too long"));
      }
      parts.push(d);
    });
    req.on("end", () => done(Buffer.concat(parts).toString("utf8")));
    req.on("error", fail);
  });
}

/** Ask another machine. Throws if there is no answer in time, or if it can't prove that it is the one. */
export class PeerLinks {
  private readonly agents = new Map<string, Agent>();
  constructor(private readonly config: ClusterConfig) {}

  ask(to: NodeNr, path: string, body: unknown, ms: number, stop?: AbortSignal): Promise<unknown> {
    const { host, port } = this.config.nodes[to];
    const text = JSON.stringify(body);
    const options = {
      host, port, path, method: "POST", agent: this.agent(to, path === "/member" ? "questions" : "commands"),
      timeout: ms,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) },
    };
    let stopped = (): void => {};
    return new Promise((done, fail) => {
      // Node says nothing about a question that still waits for a connection before it has one, not even that it was given up. So the one who asks hears it from here (B54).
      const giveUp = (why: Error): void => (clearTimeout(timer), req.destroy(why), fail(why));
      const tooLate = (): void => giveUp(new Error(`machine ${to} does not answer`));
      stopped = () => giveUp(new Error("nobody wants to know this any more"));
      stop?.addEventListener("abort", stopped);
      // `timeout` is about a connection on which nothing happens. This is also about a question that still waits for one.
      const timer = setTimeout(tooLate, ms);
      const req = request(options, (res) => {
        clearTimeout(timer);
        readAll(res).then((t) => {
          const said = JSON.parse(t) as { error?: string };
          if (res.statusCode === 200) done(said);
          else fail(new Error(`machine ${to}: ${said.error ?? res.statusCode}`));
        }).catch(fail);
      });
      req.on("timeout", tooLate);
      req.on("error", (e) => (clearTimeout(timer), fail(e)));
      req.end(text);
      if (stop?.aborted === true) stopped();
    }).finally(() => stop?.removeEventListener("abort", stopped));
  }

  /**
   * The connections to a machine. The proof belongs to all of them and not to one question: with a function of its own for each question, Node
   * would not use a connection a second time, and every question would begin with a handshake (B44).
   */
  private agent(to: NodeNr, kind: keyof typeof SOCKETS): Agent {
    const name = `${to} ${kind}`;
    const known = this.agents.get(name);
    if (known !== undefined) return known;
    const [key] = this.config.keys[to] as readonly [string, ...string[]];
    const proof = { psk: Buffer.from(key, "hex"), identity: identity(this.config.cluster, this.config.me, nameOf(key)) };
    const agent = new Agent({
      ...TLS, keepAlive: true, maxCachedSessions: 0, maxSockets: SOCKETS[kind],
      pskCallback: () => proof,
      checkServerIdentity: () => undefined, // there is no certificate; the key is the proof
    } as AgentOptions);
    this.agents.set(name, agent);
    return agent;
  }

  close(): void {
    for (const a of this.agents.values()) a.destroy();
  }
}
