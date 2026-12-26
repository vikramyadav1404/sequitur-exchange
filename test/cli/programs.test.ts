// The real programs as real processes (D63, D64): the ones that may change a market keep each other out, a damaged market is
// refused with a message and an exit code, and what the operator accepts is done. The other tests call functions; this one
// shows that every program really uses them. It compiles the sources to a folder of its own first.

import { spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { encodeEvent, parseEventLine } from "../../src/log/eventLog.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { nodeFs } from "../../src/storage/nodeFs.js";
import type { EngineCommand, ParticipantId } from "../../src/domain/types.js";
import { start, stop } from "../support/programs.js";

// Most of the time here goes into starting programs, some of them more than twenty times in one test. How long one start takes is up to the computer: on a Windows
// laptop this file has needed many times as long as on Linux. The limit is only there to end a test that hangs.
vi.setConfig({ testTimeout: 300_000 });

const root = mkdtempSync(join(tmpdir(), "seq-programs-"));
const running = new Set<ChildProcess>();

beforeAll(() => {
  const r = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json", "--outDir", join(root, "dist")], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`the sources do not compile:\n${r.stdout}${r.stderr}`);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  mkdirSync(join(root, "web/dist/single"), { recursive: true });
  writeFileSync(join(root, "web/dist/single/index.html"), "<p>the page</p>");
}, 120_000);
afterEach(async () => {
  for (const p of running) await kill(p);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const program = (name: string): string => join(root, "dist/cli", `${name}.js`);
function run(name: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [program(name), ...args], { encoding: "utf8" });
  // Node also ends with 1 when a program breaks down. So a test that only looks at the exit code could take that for an answer (B51).
  if (/^ {4}at .*[:/\\]/m.test(r.stderr)) throw new Error(`${name} ${args.join(" ")} broke down:\n${r.stderr}`);
  return { code: r.status, out: r.stdout, err: r.stderr.replace(/^\(.*\n/gm, "") }; // Node 24.0 warns that its SQLite is new
}

async function kill(p: ChildProcess): Promise<void> {
  running.delete(p);
  await stop(p, "kill");
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/** Start `serve`. Resolves with everything that it has printed once it is up. */
async function serve(dir: string): Promise<{ process: ChildProcess; printed: string; all: () => string; port: number }> {
  const port = await freePort();
  const p = start([program("serve"), "--dir", dir, "--port", String(port), "--no-house"]);
  running.add(p);
  let printed = "";
  await new Promise<void>((up, down) => {
    p.stdout.on("data", (d) => (printed += String(d)).includes("Ctrl+C") && up());
    p.stderr.on("data", (d) => (printed += String(d)));
    p.once("exit", (code) => down(new Error(`serve ended with ${code}: ${printed}`)));
  });
  return { process: p, printed, all: () => printed, port };
}

let n = 0;
/** A market folder with `events` events and a snapshot after every tenth one, made by `simulate --dir`. */
function market(events: number): string {
  const dir = join(root, `market${++n}`);
  expect(run("simulate", "--dir", dir, "--n", String(events), "--snapshot-every", "10")).toMatchObject({ code: 0, err: "" });
  return dir;
}
const log = (dir: string): string => join(dir, "log.ndjson");
const files = (dir: string): [string, string][] => readdirSync(dir).filter((f) => f !== "market.lock").map((f) => [f, readFileSync(join(dir, f), "latin1")]);
/** One bit of record `k` changes. */
function damage(dir: string, k: number): void {
  const bytes = readFileSync(log(dir));
  const at = bytes.indexOf(`"seq":${k},`) + 30;
  bytes[at] = (bytes[at] as number) ^ 1;
  writeFileSync(log(dir), bytes);
}

describe("one program per market", () => {
  it("while a server runs, no other program gets its market, not even through a link; after a kill the next one does", async () => {
    const dir = market(5);
    const link = `${dir}-link`;
    symlinkSync(dir, link, "junction");
    const server = await serve(dir);
    const before = files(dir);
    for (const name of [dir, link]) {
      const taken = `error: the market in ${name} is already open in another process`;
      expect(run("recover", name)).toEqual({ code: 2, out: "", err: `${taken}. Recovery may change its files, so stop that one first.\n` });
      expect(run("recover", name, "--accept-loss").code).toBe(2);
      expect(run("simulate", "--dir", name)).toEqual({ code: 2, out: "", err: `${taken}. Use an empty directory.\n` });
      expect(run("serve", "--dir", name, "--port", String(await freePort()))).toEqual({ code: 2, out: "", err: `${taken}. Is the server already running?\n` });
    }
    expect(files(dir)).toEqual(before);
    await kill(server.process);
    expect(run("recover", link)).toMatchObject({ code: 0, err: "" });
    expect((await serve(link)).printed).toContain("5 events recovered");
  });
});

describe("a damaged market", () => {
  it("is refused by every program, with a message and without a change; --accept-loss goes on and keeps what it cuts off", async () => {
    const dir = market(25);
    const good = run("recover", dir).out;
    expect(good).toContain("log:       25 valid record(s)\nstart:     snap-000000000020.json\nreplayed:  5 event(s)\n");
    cpSync(dir, `${dir}-backup`, { recursive: true });
    damage(dir, 3);
    const before = files(dir);
    const refused = run("recover", dir);
    expect([refused.code, refused.out]).toEqual([2, ""]);
    expect(refused.err).toMatch(/^error: .*log\.ndjson is damaged: record 3: checksum mismatch\. No file was changed\.\n {2}Behind the damage there are 22 good record\(s\), number 4 to 25\.\n/);
    expect(refused.err).toContain(`npm run recover -- ${dir} --accept-loss`);
    expect(run("serve", "--dir", dir, "--port", String(await freePort()))).toEqual(refused);
    expect(run("simulate", "--dir", dir)).toEqual(refused);
    expect(files(dir)).toEqual(before);

    const accepted = run("recover", dir, "--accept-loss");
    expect([accepted.code, accepted.err]).toEqual([0, ""]);
    expect(accepted.out).toMatch(/^log: {7}2 valid record\(s\), cut \d+ char\(s\) off the end\n {11}stopped at: record 3: checksum mismatch\n {11}kept in: log\.cut-000000000003\nskipped: {3}snap-000000000020\.json: lastSeq 20 is beyond the log \(2 events\)\n/);
    expect(readFileSync(log(dir), "latin1") + readFileSync(join(dir, "log.cut-000000000003"), "latin1")).toBe(before.find(([f]) => f === "log.ndjson")?.[1]);
    expect((await serve(dir)).printed).toMatch(/2 events recovered \(all replayed\)\n {2}recovery: {4}log\.chain had no head, so nobody can say if the 2 events in the log are as they were written\. .*\n\n/); // the only one was behind the damage (D97)

    writeFileSync(log(`${dir}-backup`), readFileSync(log(`${dir}-backup`)));
    expect(run("recover", `${dir}-backup`).out).toBe(good); // a good copy is as good as before
  });

  it("a write that was cut short does not stop the server; it says what it has cut off", async () => {
    const dir = market(12);
    const written = readFileSync(log(dir), "latin1");
    const next = (written.split("\n").at(-2) as string).replace('"seq":12', '"seq":13'); // a crash in the middle of event 13
    const text = `${written}${next.slice(0, -50)}`;
    writeFileSync(log(dir), text, "latin1");
    const { printed } = await serve(dir);
    expect(printed).toMatch(/12 events recovered \(snap-000000000010\.json and 2 replayed\)\n {2}recovery: {4}the last write was not finished: \d+ character\(s\) after event 12 were cut off and kept in log\.cut-000000000013\n/);
    expect(readFileSync(log(dir), "latin1") + readFileSync(join(dir, "log.cut-000000000013"), "latin1")).toBe(text);
  });

  it("a log that somebody has changed, with all checksums right, is refused by every program; `chain` says where, and compares it with a head from another place (D97)", async () => {
    const dir = join(root, "forged");
    expect(run("simulate", "--n", "250", "--seed", "5", "--dir", dir).code).toBe(0);
    const s = await serve(dir); // the last word of the server is a line that somebody can keep
    await stop(s.process, "ask");
    running.delete(s.process);
    const [, seq, head] = /\nStopped after event (\d+)\..*\nSHA-256 of the log \d+:([0-9a-f]{64})\. /.exec(s.all()) as unknown as [string, string, string];
    const good = run("chain", dir, "--expect", `${seq}:${head}`);
    expect([good.code, good.out]).toEqual([0, `log:       ${seq} events, SHA-256 ${seq}:${head}\nlog.chain: 5 head(s), and all of them are right. The last one is after event ${seq}, when the market was closed\nexpected:  right, up to event ${seq} it is the log that was expected\n`]);

    const lines = readFileSync(log(dir), "latin1").trimEnd().split("\n");
    const first = createHash("sha256").update(`${lines.slice(0, 120).join("\n")}\n`).digest("hex"); // a line from an earlier day
    expect(run("chain", dir, "--expect", `120:${first}`)).toMatchObject({ code: 0, out: expect.stringContaining("right, up to event 120 it is the log that was expected") });
    expect(run("chain", dir, "--expect", `9999:${first}`)).toMatchObject({ code: 1, out: expect.stringContaining(`WRONG, the log has only ${seq} events`) });
    const event = parseEventLine(lines[119] as string);
    if (!event.ok) throw new Error(event.error);
    lines[119] = encodeEvent({ ...event.value, ts: event.value.ts + 1 });
    writeFileSync(log(dir), `${lines.join("\n")}\n`);
    const before = files(dir);
    const refused = run("recover", dir);
    expect([refused.code, refused.out, refused.err.split("\n")[0]]).toEqual([2, "", `error: ${dir}/log.ndjson is not as it was written: something between event 101 and event 200 is different. No file was changed.`]);
    expect(run("recover", dir, "--accept-loss")).toEqual(refused);
    expect(run("serve", "--dir", dir, "--port", String(await freePort()))).toEqual(refused);
    const forged = run("chain", dir, "--expect", `${seq}:${head}`);
    expect([forged.code, forged.out.split("\n").slice(1)]).toEqual([1, ["log.chain: NOT the log that was written: something between event 101 and event 200 is different", `expected:  WRONG, up to event ${seq} it is another log`, ""]]);
    expect(run("chain", log(dir), "--expect", `${seq}:${head}`)).toEqual(forged);
    expect(files(dir)).toEqual(before);

    // A server that is killed: what came in a second before has a head already.
    const quiet = market(5);
    const killed = await serve(quiet);
    const ask = async (path: string, body: object, token = "") => (await (await fetch(`http://127.0.0.1:${killed.port}/api/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).json()) as { token: string; seq: number };
    const { token } = await ask("join", { name: "Asha" });
    expect((await ask("orders", { type: "NewLimit", side: "Buy", price: 80, qty: 1 }, token)).seq).toBe(6);
    // The file is asked and not the program, because on a slow computer the starts of the program alone would take these five seconds.
    await expect.poll(() => readFileSync(join(quiet, "log.chain"), "latin1"), { timeout: 5_000 }).toMatch(/^\{"seq":6,/m);
    expect(run("chain", quiet).out).toContain("The last one is after event 6\n");
    await kill(killed.process);
    expect(run("chain", quiet).code).toBe(0);

    const broken = market(12);
    damage(broken, 7);
    expect(run("chain", broken)).toMatchObject({ code: 1, out: expect.stringMatching(/^log: {7}6 events, .*\n {11}behind them it can't be read: record 7: checksum mismatch\nlog\.chain: the log had at least 12 events\n$/) });

    // Without the file next to it only the head from another place is left.
    rmSync(join(dir, "log.chain"));
    expect([run("chain", dir).code, run("chain", log(dir), "--expect", `${seq}:${head}`).code]).toEqual([0, 1]);
    expect((await serve(dir)).printed).toContain(`log.chain had no head, so nobody can say if the ${seq} events in the log are as they were written`);
    expect([run("chain").code, run("chain", dir, "--expect", "12").code, run("chain", join(root, "nothing")).code]).toEqual([2, 2, 2]);
  });

  it("`chain` takes the folder of a market or the log in it, and finds the heads next to it either way (B51)", () => {
    const dir = join(root, "chained");
    expect(run("simulate", "--n", "250", "--seed", "5", "--dir", dir).code).toBe(0);
    const folder = run("chain", dir);
    expect(folder).toMatchObject({ code: 0, out: expect.stringMatching(/^log: {7}250 events, .*\nlog\.chain: \d+ head\(s\), and all of them are right\./) });
    expect(run("chain", log(dir))).toEqual(folder); // with the slashes of this system
    expect(run("chain", `${dir}/log.ndjson`)).toEqual(folder);
    const empty = join(root, "empty");
    mkdirSync(empty);
    expect(run("chain", empty)).toEqual({ code: 2, out: "", err: `error: there is no log at ${empty}/log.ndjson\n` });
  });

  it("a snapshot that can't be used is named", async () => {
    const dir = market(25);
    const path = join(dir, "snap-000000000020.json");
    writeFileSync(path, readFileSync(path, "utf8").replace('"hash":"', '"hash":"0'));
    expect((await serve(dir)).printed).toContain("25 events recovered (snap-000000000010.json and 15 replayed)\n  recovery:    not used: snap-000000000020.json: hash does not match the state\n");
  });

  it("no program empties the log of a market because it was told to write to that file", () => {
    const dir = market(12);
    const before = files(dir);
    const refused = { code: 2, err: `error: ${log(dir)} is the log of a market, and this would empty it. Choose another name.\n` };
    expect(run("simulate", "--out", log(dir))).toMatchObject(refused);
    expect(run("simulate", "--out", join(root, "new.ndjson"), "--checkpoints-out", log(dir))).toMatchObject(refused);
    expect(run("replay", log(dir), "--every", "5", "--checkpoints-out", log(dir))).toMatchObject(refused);
    expect(files(dir)).toEqual(before);
    for (let i = 0; i < 2; i++) expect(run("simulate", "--out", join(root, "new.ndjson"))).toMatchObject({ code: 0, err: "" }); // any other file is written anew
    expect(["first", "second"].map(() => run("simulate", "--out", join(root, "log.ndjson")).code)).toEqual([0, 2]);
  });

  it("`replay` and `recover` say that a market is halted, and since when (D88)", () => {
    const dir = market(12);
    const both = () => [run("replay", log(dir)), run("recover", dir)].map(({ code, out }) => [code, /^halted: .*$/m.exec(out)?.[0]]);
    const add = (command: EngineCommand) => DurableExchange.open(nodeFs, dir, new FakeClock(), { durability: { kind: "per-event" } }).submit(command);
    expect(both()).toEqual([[0, undefined], [0, undefined]]);
    add({ type: "Halt" });
    expect(both()).toEqual([[0, "halted:    since event 13"], [0, "halted:    since event 13"]]);
    add({ type: "Resume" });
    expect(both()).toEqual([[0, undefined], [0, undefined]]);
  });

  it("and who is disabled (D92)", () => {
    const dir = market(12);
    const both = () => [run("replay", log(dir)), run("recover", dir)].map(({ code, out }) => [code, out.match(/^disabled: .*$/gm)]);
    const add = (type: "Disable" | "Enable", participant: string) => DurableExchange.open(nodeFs, dir, new FakeClock(), { durability: { kind: "per-event" } }).submit({ type, participant: participant as ParticipantId });
    add("Disable", "P1");
    add("Disable", "P2");
    const lines = ["disabled:  P1, since event 13", "disabled:  P2, since event 14"];
    expect(both()).toEqual([[0, lines], [0, lines]]);
    add("Enable", "P1");
    add("Enable", "P2");
    expect(both()).toEqual([[0, null], [0, null]]);
  });

  it("where there is nothing, `recover` makes nothing", () => {
    const dir = join(root, "nothing");
    expect(run("recover", dir)).toMatchObject({ code: 0, err: "", out: expect.stringMatching(/^log: {7}0 valid record\(s\)\nstart: {5}empty state\n/) });
    expect(readdirSync(root)).not.toContain("nothing");
    expect(run("recover")).toMatchObject({ code: 2, err: "error: usage: recover <dir> [--accept-loss]\n" });
  });
});
