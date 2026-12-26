// The server program as a real process (D75-D77): it does not start with settings that make no sense, keeps its files to itself, does not
// print what is secret, and goes on when it has no files left to open.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { nodeFs, othersCanRead } from "../../src/storage/nodeFs.js";
import { linkToFile } from "../support/links.js";
import { start, stop as end, type Started as Program } from "../support/programs.js";

// Most of the time here goes into starting programs, some of them more than twenty times in one test. How long one start takes is up to the computer: on a Windows
// laptop this file has needed many times as long as on Linux. The limit is only there to end a test that hangs.
vi.setConfig({ testTimeout: 300_000 });

// Windows has no modes: who may read a file is up to the folder, and the program can neither say nor see it (docs/security.md, "Files"). So whatever is about modes here
// is only looked at on the other systems. Windows has no `ulimit` either.
const posix = process.platform !== "win32";
const root = mkdtempSync(join(tmpdir(), "seq-safely-"));
const program = join(root, "dist/cli/serve.js");
const running = new Set<ChildProcess>();
const { SEQUITUR_OPERATOR_KEY: _key, SEQUITUR_METRICS_KEY: _metrics, PORT: _port, ...env } = process.env;

beforeAll(() => {
  const r = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json", "--outDir", join(root, "dist")], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`the sources do not compile:\n${r.stdout}${r.stderr}`);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  mkdirSync(join(root, "web/dist/single"), { recursive: true });
  writeFileSync(join(root, "web/dist/single/index.html"), "<p>the page</p>");
}, 120_000);
afterEach(async () => {
  for (const p of running) await stop(p, "kill");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function stop(p: ChildProcess, how: "ask" | "kill"): Promise<void> {
  running.delete(p);
  await end(p, how);
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

let n = 0;
const newDir = (): string => join(root, `market${++n}`);
type Started = { process: ChildProcess; printed: () => string; port: number; get: (path: string, headers?: Record<string, string>) => Promise<Response>; post: (path: string, body: object, token?: string) => Promise<Response> };

async function serve(dir: string, args: string[] = [], more: { env?: Record<string, string>; files?: number; node?: string[] } = {}): Promise<Started> {
  const port = await freePort();
  const all = [...(more.node ?? []), program, "--dir", dir, "--port", String(port), "--no-house", ...args];
  const vars = { ...env, ...more.env };
  const p = more.files === undefined ? start(all, vars) : (spawn("sh", ["-c", `ulimit -n ${more.files} && exec "$0" "$@"`, process.execPath, ...all], { stdio: ["ignore", "pipe", "pipe"], env: vars }) as Program);
  running.add(p);
  let printed = "";
  await new Promise<void>((up, down) => {
    p.stdout.on("data", (d) => (printed += String(d)).includes("Ctrl+C") && up());
    p.stderr.on("data", (d) => (printed += String(d)));
    p.once("exit", (code) => down(new Error(`serve ended with ${code}: ${printed}`)));
  });
  const at = `http://127.0.0.1:${port}`;
  return {
    process: p,
    printed: () => printed,
    port,
    get: (path, headers = {}) => fetch(at + path, { headers }),
    post: (path, body, token) => fetch(at + path, { method: "POST", headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) }),
  };
}
const enter = async (s: Started, name: string): Promise<string> => ((await (await s.post("/api/join", { name })).json()) as { token: string }).token;
const buy = { type: "NewLimit", side: "Buy", price: 90, qty: 1, ref: "r1" };
const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);

describe("the settings", () => {
  it("without what it needs the server does not start, makes no market, and does not repeat a secret", () => {
    const dir = newDir();
    const tries: [string[], Record<string, string>, string][] = [
      [["--host", "0.0.0.0"], {}, "under which name"],
      [["--host", "0.0.0.0", "--name", "https://a.example"], {}, "--name takes host names"],
      [["--proxy"], {}, "--proxy needs --name"],
      [["--port", "http"], {}, "the port must be a number"],
      [[], { PORT: "99999" }, "the port must be a number"],
      [[], { SEQUITUR_OPERATOR_KEY: "hunter2-hunter2" }, "SEQUITUR_OPERATOR_KEY must have"],
      [[], { SEQUITUR_METRICS_KEY: "hunter2-hunter2" }, "SEQUITUR_METRICS_KEY must have"],
      [[], { SEQUITUR_METRICS_KEY: "hunter2".repeat(5), SEQUITUR_OPERATOR_KEY: "hunter2".repeat(5) }, "must be two different keys"],
      [["--unsafe"], {}, "--unsafe"],
    ];
    for (const [args, vars, message] of tries) {
      const r = spawnSync(process.execPath, [program, "--dir", dir, ...args], { encoding: "utf8", env: { ...env, ...vars } });
      expect([r.status, r.stdout], args.join(" ")).toEqual([2, ""]);
      expect(r.stderr, args.join(" ")).toContain(message);
      expect(r.stderr).not.toContain("hunter2");
      expect(existsSync(dir)).toBe(false);
    }
  });

  it("a server that others can reach shows its log to traders only, wants a ref, and answers under its own names only", async () => {
    const s = await serve(newDir(), ["--name", "market.example", "--proxy"]);
    expect((await s.get("/api/log?after=0")).status).toBe(401);
    const token = await enter(s, "Asha");
    expect((await s.get("/api/log?after=0", { authorization: `Bearer ${token}` })).status).toBe(200);
    const { ref: _ref, ...without } = buy;
    expect([(await s.post("/api/orders", without, token)).status, (await s.post("/api/orders", buy, token)).status]).toEqual([400, 200]);
    const as = (host: string) =>
      new Promise<string>((done) => {
        const socket = connect(s.port, "127.0.0.1", () => socket.write(`GET /api/status HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
        let text = "";
        socket.on("data", (d) => (text += String(d)));
        socket.on("close", () => done(text.slice(9, 12)));
      });
    expect([await as("market.example"), await as("localhost"), await as("other.example")]).toEqual(["200", "200", "403"]);
  });
});

describe("a program that watches the server (D93)", () => {
  it("hears that it is alive and ready, reads its numbers with the key for that, and the key is printed nowhere", async () => {
    const dir = newDir();
    const key = "0123456789abcdef0123456789abcdef";
    const s = await serve(dir, ["--name", "market.example"], { env: { SEQUITUR_METRICS_KEY: key } });
    expect([(await s.get("/livez")).status, await (await s.get("/readyz")).json(), (await s.get("/metrics")).status]).toEqual([200, { ready: true }, 403]);
    const token = await enter(s, "Asha");
    for (const ref of ["a", "b", "c"]) await s.post("/api/orders", { ...buy, ref }, token);
    const text = await (await s.get("/metrics", { authorization: `Bearer ${key}` })).text();
    const number = (name: string): number => Number(new RegExp(`^${name} (\\S+)$`, "m").exec(text)?.[1]);
    expect([number('sequitur_commands_total\\{type="NewLimit"\\}'), number("sequitur_events_total"), number("sequitur_order_seconds_count"), number("sequitur_ready")]).toEqual([3, 4, 3, 1]);
    expect([number("sequitur_fsync_seconds_count") > 5, number("sequitur_log_bytes")]).toEqual([true, statSync(join(dir, "log.ndjson")).size]);
    expect(text).not.toContain("Asha");
    await stop(s.process, "ask");
    expect(s.printed()).not.toContain(key);
  });
});

describe("a trader who is gone (D94)", () => {
  it("loses his orders if he has asked for it, also when the server was killed in between; the numbers say so", async () => {
    const dir = newDir();
    const key = "k".repeat(32);
    const first = await serve(dir, [], { env: { SEQUITUR_OPERATOR_KEY: key } });
    const [asha, ravi] = [await enter(first, "Asha"), await enter(first, "Ravi")];
    for (const token of [asha, ravi]) expect((await first.post("/api/orders", buy, token)).status).toBe(200);
    for (const token of [asha, ravi]) expect(await (await first.post("/api/alive", { cancelAfter: 10 }, token)).json()).toEqual({ cancelAfter: 10 });
    await stop(first.process, "kill");
    const again = await serve(dir, [], { env: { SEQUITUR_OPERATOR_KEY: key } });
    const numbers = async () => (await (await again.get("/metrics", { "x-operator": key })).text()).split("\n").filter((l) => l.startsWith("sequitur_disconnect"));
    expect(await numbers()).toEqual(expect.arrayContaining(["sequitur_disconnect_timers 2", "sequitur_disconnect_cancels_total 0"]));
    const calls = setInterval(() => void again.post("/api/alive", {}, ravi), 1_000); // he is there, and she is not
    await expect.poll(numbers, { timeout: 25_000, interval: 250 }).toContain("sequitur_disconnect_cancels_total 1");
    await new Promise((done) => setTimeout(done, 1_500));
    clearInterval(calls);
    expect(await numbers()).toContain("sequitur_disconnect_cancels_total 1");
    const { lines } = (await (await again.get("/api/log?after=0", { authorization: `Bearer ${ravi}` })).json()) as { lines: string[] };
    expect(lines.map((l) => JSON.parse(l) as { command: { type: string } }).map((e) => e.command.type)).toEqual(["ConfigSet", "NewLimit", "NewLimit", "CancelAll"]);
    expect(await (await again.post("/api/alive", {}, asha)).json()).toEqual({ cancelAfter: 10 });
    await stop(again.process, "ask");
    expect(again.process.exitCode).toBe(0);
  });
});

describe("passwords (D95)", () => {
  it("stand in no file and in no line that the server prints; the account is there after a crash, and --accounts says who gets a name", async () => {
    const dir = newDir();
    const [good, other] = ["seven green boats at dawn", "a kettle under the stairs"];
    const key = "k".repeat(32);
    const options = { env: { SEQUITUR_OPERATOR_KEY: key } };
    const first = await serve(dir, ["--accounts", "password"], options);
    const said: string[] = [];
    const ask = async (s: Started, path: string, body: object, token?: string) => {
      const r = await s.post(path, body, token);
      const text = await r.text();
      said.push(text);
      return [r.status, (JSON.parse(text) as { token?: string }).token ?? ""] as const;
    };
    expect((await ask(first, "/api/join", { name: "Ravi" }))[0]).toBe(403);
    const [code, token] = await ask(first, "/api/register", { name: "Asha", password: good });
    expect([code, (await ask(first, "/api/register", { name: "Asha", password: other }))[0]]).toEqual([200, 409]);
    expect((await ask(first, "/api/orders", { ...buy, password: good }, token))[0]).toBe(400);
    expect([(await ask(first, "/api/login", { name: "Asha", password: other }))[0], (await ask(first, `/api/login?password=${encodeURIComponent(good)}`, { name: good, password: good }))[0]]).toEqual([401, 401]);
    expect((await ask(first, "/api/password", { password: good, newPassword: other }, token))[0]).toBe(200);
    await stop(first.process, "kill");
    const again = await serve(dir, [], options);
    expect([(await ask(again, "/api/login", { name: "Asha", password: good }))[0], (await ask(again, "/api/login", { name: "Asha", password: other }))[0]]).toEqual([401, 200]);
    expect((await ask(again, "/api/join", { name: "Ravi" }))[0]).toBe(200); // without --accounts everybody gets a name again
    const numbers = await (await again.get("/metrics", { "x-operator": key })).text();
    expect(numbers).toContain('sequitur_passwords_total{is="wrong"} 1\n');
    await stop(again.process, "ask");
    const files = readdirSync(dir).map((name) => readFileSync(join(dir, name), "latin1"));
    for (const text of [...files, first.printed(), again.printed(), numbers, ...said]) for (const word of ["boats", "kettle"]) expect(text.includes(word)).toBe(false);
    expect(files.filter((text) => text.includes("$scrypt$"))).toHaveLength(1);
    if (posix) expect(mode(join(dir, "names.key"))).toBe("600");
  });

  it("are not taken from another computer over plain http", async (test) => {
    const address = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal)?.address;
    if (address === undefined) return test.skip("this computer has no other address");
    const s = await serve(newDir(), ["--lan"]);
    const at = `http://${address}:${s.port}`;
    const headers = { "content-type": "application/json" };
    expect(((await (await fetch(`${at}/api/status`)).json()) as { accounts: object }).accounts).toEqual({ newNames: "open", passwords: false });
    for (const path of ["register", "login", "password"]) {
      const r = await fetch(`${at}/api/${path}`, { method: "POST", headers, body: JSON.stringify({ name: "Asha", password: "seven green boats at dawn", newPassword: "seven green boats at dawn" }) });
      expect([r.status, ((await r.json()) as { error: string }).error], path).toEqual([403, expect.stringContaining("only taken over https")]);
    }
    expect((await fetch(`${at}/api/join`, { method: "POST", headers, body: '{"name":"Asha"}' })).status).toBe(200);
    expect(s.printed()).toContain("it takes no passwords");
  });
});

describe("the market for everybody (D96)", () => {
  it("is there for everybody only with --public-data, on a server that others can reach, too", async () => {
    const closed = await serve(newDir());
    expect((await closed.get("/api/market")).status).toBe(403);
    await stop(closed.process, "kill");
    const open = await serve(newDir(), ["--public-data", "--name", "market.example.com", "--proxy"]);
    const token = await enter(open, "Asha");
    const { at } = (await (await open.get("/api/market")).json()) as { at: string };
    const news = open.get(`/api/market?after=${at}`);
    expect((await open.post("/api/orders", buy, token)).status).toBe(200);
    const text = await (await news).text();
    expect(JSON.parse(text)).toMatchObject({ phase: "Continuous", bids: [[90, 1]], asks: [], trades: [] });
    expect(text).not.toMatch(/T-|Asha|r1|order/);
    expect((await open.get("/api/log?after=0")).status).toBe(401);
  });
});

describe("what is secret", () => {
  it("is in none of the lines that the server prints, and in no file that others can read", async () => {
    const dir = newDir();
    const s = await serve(dir, ["--name", "market.example"]);
    const token = await enter(s, "Asha");
    await s.post("/api/orders", buy, token);
    await s.post("/api/orders", { type: "PhaseChange", to: token }, token);
    await fetch(`http://127.0.0.1:${s.port}/${token}`, { headers: { authorization: `Bearer ${token}x`, "x-operator": token } });
    await stop(s.process, "ask");
    const link = readFileSync(join(dir, "operator.link"), "utf8");
    const operatorKey = /#operator=([\w-]{22})\n$/.exec(link)?.[1] as string;
    const namesKey = readFileSync(join(dir, "names.key"), "utf8").split("\n")[0] as string;
    expect(namesKey).toMatch(/^[0-9a-f]{64}$/);
    for (const secret of [operatorKey, namesKey, token]) expect(s.printed()).not.toContain(secret);
    expect(readFileSync(join(dir, "log.ndjson"), "utf8")).not.toContain(token);
    if (posix) {
      expect(mode(dir)).toBe("700");
      for (const f of readdirSync(dir).filter((f) => !statSync(join(dir, f)).isSocket())) expect([f, mode(join(dir, f))]).toEqual([f, "600"]);
    }
    // A key that the operator has chosen is not printed either, and there is no file with it.
    const other = newDir();
    const chosen = "0123456789abcdef0123456789abcdef";
    const t = await serve(other, ["--name", "market.example"], { env: { SEQUITUR_OPERATOR_KEY: chosen } });
    expect([t.printed().includes(chosen), existsSync(join(other, "operator.link"))]).toEqual([false, false]);
  });

  it("a key that others could read is closed and named; with --new-names-key the tokens made with it are worthless", async () => {
    const dir = newDir();
    const first = await serve(dir);
    const token = await enter(first, "Asha");
    await first.post("/api/orders", buy, token);
    await stop(first.process, "ask");
    if (posix) chmodSync(join(dir, "names.key"), 0o644);
    const second = await serve(dir);
    if (posix) {
      expect(second.printed()).toContain("could read");
      expect(mode(join(dir, "names.key"))).toBe("600");
    }
    expect((await second.get("/api/log?after=0", { authorization: `Bearer ${token}` })).status).toBe(200);
    expect((await second.post("/api/orders", { ...buy, ref: "r2" }, token)).status).toBe(200);
    await stop(second.process, "ask");

    const third = await serve(dir, ["--new-names-key"]);
    expect((await third.post("/api/orders", { ...buy, ref: "r3" }, token)).status).toBe(401);
    expect((await third.post("/api/join", { name: "Asha" })).status).toBe(409); // still hers: the operator can give it back
    const link = /operator=([\w-]+)/.exec(third.printed())?.[1] as string;
    const ravi = await enter(third, "Ravi");
    const given = await fetch(`http://127.0.0.1:${third.port}/api/revoke`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ravi}`, "x-operator": link }, body: '{"name":"Asha"}' });
    const fresh = ((await given.json()) as { token: string }).token;
    expect((await third.post("/api/orders", { ...buy, ref: "r3" }, fresh)).status).toBe(200);
  });
});

describe("the files", () => {
  it("nothing is written through a link that somebody has put there", (test) => {
    const dir = newDir();
    mkdirSync(dir);
    const victim = join(dir, "victim");
    writeFileSync(victim, "untouched");
    linkToFile(test, victim, join(dir, "link"));
    linkToFile(test, join(dir, "nowhere"), join(dir, "dangling"));
    expect(() => nodeFs.create(join(dir, "link"))).toThrow("ELOOP");
    expect(() => nodeFs.create(join(dir, "dangling"))).toThrow("ELOOP");
    expect([readFileSync(victim, "utf8"), existsSync(join(dir, "nowhere"))]).toEqual(["untouched", false]);
    nodeFs.create(join(dir, "own"));
    if (posix) expect([mode(join(dir, "own")), othersCanRead(join(dir, "own")), othersCanRead(victim), othersCanRead(join(dir, "none"))]).toEqual(["600", false, true, false]);
  });

  // On Linux and macOS the program itself takes care of that. On Windows no program can, only Node itself with a flag, and `npm run serve` gives it (B53).
  it.each([...(posix ? [{ way: "dist/cli/serve.js", node: [] }] : []), { way: "npm run serve", node: flagsOfServe() }])("the debugger does not open when somebody sends its signal ($way)", async ({ node }) => {
    const anyPort = "--inspect-port=0"; // the usual port could be taken, and then nothing would open and nobody would know why
    const s = await serve(newDir(), [], { node: [anyPort, ...node] });
    openDebugger(s.process);
    // Another program gets the same. When its debugger is open, this one has had more than enough time.
    const other = start([anyPort, "-e", "setInterval(() => {}, 1000); console.log('up')"], env);
    running.add(other);
    let said = "";
    for (const from of [other.stdout, other.stderr]) from.on("data", (d) => (said += String(d)));
    await expect.poll(() => said, { timeout: 60_000 }).toContain("up");
    openDebugger(other);
    await expect.poll(() => said, { timeout: 60_000 }).toContain("Debugger listening on");
    expect(s.printed()).not.toMatch(/debugger|inspector/i);
    expect((await s.get("/api/status")).status).toBe(200);
  });
});

/** The flags that `npm run serve` gives to Node. */
function flagsOfServe(): string[] {
  const { serve } = (JSON.parse(readFileSync("package.json", "utf8")) as { scripts: { serve: string } }).scripts;
  return (/ node (.*)dist\/cli\/serve\.js$/.exec(serve)?.[1] as string).split(" ").filter((flag) => flag !== "");
}

/** Ask a running Node to open its debugger: with a signal, and on Windows, where there is none, with the function that Node has for it. */
function openDebugger(p: ChildProcess): void {
  if (posix) p.kill("SIGUSR1");
  else {
    try {
      (process as unknown as { _debugProcess(pid: number): void })._debugProcess(p.pid as number);
    } catch {
      // The other program does not take this. That the function works is seen with the second program.
    }
  }
}

// Windows has no number of open files that somebody could set for a process, and a connection there does not take one from the files. So this can't be brought about.
// That the server has only so many connections is tried on Windows, too: test/server/attacks.test.ts, "one address gets only a part of them".
describe.runIf(posix)("a system that allows few open files", () => {
  it("too many connections are closed, and the market goes on: orders, snapshots and a restart (B33)", async () => {
    const dir = newDir();
    // Behind a proxy, so that not the limit of one address closes them.
    const s = await serve(dir, ["--name", "market.example", "--proxy"], { files: 256 });
    const token = await enter(s, "Asha");
    const sockets: Socket[] = [];
    let closed = 0;
    for (let i = 0; i < 400; i++) {
      const socket = connect(s.port, "127.0.0.1");
      socket.on("error", () => {});
      socket.on("close", () => closed++);
      sockets.push(socket);
    }
    await expect.poll(() => closed, { timeout: 20_000 }).toBeGreaterThan(200);
    // While they hold every connection that there is, the market can still open its files: somebody who is connected trades.
    const first = sockets[0] as Socket;
    let answer = "";
    first.on("data", (d) => (answer += String(d)));
    const text = JSON.stringify({ ...buy, ref: "r0" });
    first.write(`POST /api/orders HTTP/1.1\r\nHost: market.example\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${text.length}\r\n\r\n${text}`);
    await expect.poll(() => answer.slice(9, 12), { timeout: 10_000 }).toBe("200");
    expect(s.process.exitCode).toBeNull();
    for (const socket of sockets) socket.destroy();
    await expect.poll(async () => (await s.post("/api/orders", buy, token).catch(() => ({ status: 0 }))).status, { timeout: 20_000 }).toBe(200);
    await stop(s.process, "ask");
    expect((await serve(dir)).printed()).toContain("events recovered");
  }, 90_000);
});

describe("a machine of a cluster (D83 to D85)", () => {
  const run = (cli: string, ...args: string[]) => spawnSync(process.execPath, [join(root, `dist/cli/${cli}.js`), ...args], { encoding: "utf8", env, timeout: 30_000 });

  it("has files of its own that nobody overwrites, and starts only with the right ones", async () => {
    const out = join(root, "keys");
    const ports = [await freePort(), await freePort(), await freePort()];
    const init = run("cluster", "init", "--nodes", ports.map((p) => `127.0.0.1:${p}`).join(), "--out", out);
    expect([init.status, readdirSync(out).sort()]).toEqual([0, ["1", "2", "3", "operator"]]);
    const file = join(out, "1/cluster.json");
    if (posix) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(init.stdout).not.toContain((JSON.parse(readFileSync(file, "utf8")) as { keys: Record<string, string[]> }).keys["2"]?.[0]);
    expect(run("cluster", "init", "--nodes", "a:1,b:1,c:1", "--out", out).stderr).toContain("is not empty");
    expect(run("cluster", "init", "--nodes", "a:1,b:1").stderr).toContain("a cluster has three machines");

    const dir = newDir();
    const port = await freePort();
    const p = start([program, "--cluster", file, "--dir", dir, "--first", "--no-house", "--port", String(port)], env);
    running.add(p);
    let printed = "";
    p.stdout.on("data", (d) => (printed += d));
    await expect.poll(() => printed, { timeout: 20_000 }).toContain("machine 1 of");
    const config = join(out, "operator/cluster.json");
    const state = run("cluster", "state", "--config", config);
    expect([state.status, state.stdout]).toEqual([1, expect.stringMatching(/machine 1: follower[\s\S]*machine 2: NO ANSWER[\s\S]*NO LEADER/)]);
    // Alone it can't lead, whatever the operator says.
    for (const more of [[], ["--alone"]]) expect(run("cluster", "lead", "1", "--config", config, ...more).stdout).toContain("machine 1 does not lead");
    await stop(p, "ask");

    // Nothing else opens this market, and it is not opened as something else.
    for (const [cli, ...args] of [["serve", "--dir", dir], ["recover", dir], ["simulate", "--dir", dir]] as const) {
      const r = run(cli, ...args);
      expect([cli, r.status, r.stderr]).toEqual([cli, 2, expect.stringContaining("belongs to a cluster of three machines")]);
    }
    expect(run("serve", "--cluster", file, "--dir", dir, "--first").stderr).toContain("is in a cluster already");
    expect(run("serve", "--cluster", join(out, "2/cluster.json"), "--dir", dir).stderr).toContain("belongs to machine 1");
    expect(run("serve", "--cluster", config, "--dir", dir).stderr).toContain("the file of the operator's program");
    expect(run("serve", "--cluster", file, "--dir", dir, "--durability", "none").stderr).toContain("can only be per-event");
    if (posix) {
      chmodSync(file, 0o644);
      expect(run("serve", "--cluster", file, "--dir", dir).stderr).toContain("other users of this computer can read");
    }
  });
});
