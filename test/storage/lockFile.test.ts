// The lock of the operating system on a file (D64), with real files and a second process.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { isMainThread } from "node:worker_threads";
import { afterAll, describe, expect, it, vi } from "vitest";
import { lockFile } from "../../src/storage/lockFile.js";

const root = mkdtempSync(join(tmpdir(), "seq-lockfile-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const isRoot = process.geteuid?.() === 0;
const NOBODY = 65534; // a user without any rights
let n = 0;
const folder = (): string => {
  const dir = join(root, String(++n));
  mkdirSync(dir);
  return dir;
};

/** Another process that asks for the same lock. It says "mine" or "busy". With `stay` it keeps it until it is killed. */
const ASK = `
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  let answer = "mine";
  try { db.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE"); } catch (e) { answer = e.errcode === 5 ? "busy" : e.message; }
  console.log(answer);
  if (process.argv[2] === "stay") setInterval(() => {}, 1000);`;
const ask = (path: string): string => spawnSync(process.execPath, ["-e", ASK, path], { encoding: "utf8" }).stdout.trim();
async function holder(path: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", ASK, path, "stay"], { stdio: ["ignore", "pipe", "ignore"] });
  expect(String((await once(child.stdout, "data"))[0]).trim()).toBe("mine");
  return child;
}

describe("lockFile", () => {
  it("keeps every other process out until it is given back, and leaves nothing but an empty file", () => {
    const dir = folder();
    const path = join(dir, "x.lock");
    const release = lockFile(path);
    expect(release).toBeTypeOf("function");
    expect(ask(path)).toBe("busy");
    expect([readdirSync(dir), statSync(path).size]).toEqual([["x.lock"], 0]);
    release?.();
    release?.(); // a second time does no harm
    expect(ask(path)).toBe("mine");
    expect([readdirSync(dir), statSync(path).size]).toEqual([["x.lock"], 0]);
  });

  it("the lock of another process counts, under whatever name the file is reached, and ends when that process is killed", async () => {
    const dir = folder();
    const child = await holder(join(dir, "x.lock"));
    symlinkSync(dir, `${dir}-link`, "junction"); // on Windows a junction needs no special rights
    expect(lockFile(join(`${dir}-link`, "x.lock"))).toBeUndefined();
    child.kill("SIGKILL");
    await once(child, "exit");
    const release = lockFile(join(dir, "x.lock"));
    expect(release).toBeTypeOf("function");
    release?.();
  });

  it("the same process can't have it twice, but as many different ones as it wants", () => {
    const dir = folder();
    const [a, b] = [lockFile(join(dir, "a.lock")), lockFile(join(dir, "b.lock"))];
    expect(lockFile(join(dir, "a.lock"))).toBeUndefined();
    a?.();
    expect(ask(join(dir, "a.lock"))).toBe("mine");
    expect(ask(join(dir, "b.lock"))).toBe("busy");
    b?.();
  });

  it("it waits a moment for a process that is just ending", async () => {
    const dir = folder();
    const path = join(dir, "x.lock");
    const child = await holder(path);
    // It waits in this thread, so somebody else has to end the other process: when he sees a file, and that is made right before the wait begins.
    const go = join(dir, "go");
    const killer = spawn(process.execPath, ["-e", `console.log("ready"); setInterval(() => { if (require("node:fs").existsSync(process.argv[1])) setTimeout(() => { process.kill(${child.pid}, "SIGKILL"); process.exit(); }, 200); }, 10)`, go], { stdio: ["ignore", "pipe", "ignore"] });
    await once(killer.stdout, "data");
    // How long a moment is on a busy computer nobody knows. So everything here has a hundred times the patience that the program asks for. If it asked for none, this would not wait.
    vi.resetModules();
    vi.doMock("node:sqlite", async (original) => {
      const { DatabaseSync, ...rest } = await original<typeof import("node:sqlite")>();
      return { ...rest, DatabaseSync: class extends DatabaseSync { constructor(at: string, options: { timeout?: number }) { super(at, { ...options, timeout: (options.timeout ?? 0) * 100 }); } } };
    });
    const { lockFile: patient } = await import("../../src/storage/lockFile.js");
    vi.doUnmock("node:sqlite");
    writeFileSync(go, "");
    const begun = performance.now();
    const release = patient(path);
    expect(release).toBeTypeOf("function");
    expect(performance.now() - begun).toBeGreaterThan(150); // so it did wait: before that nobody has ended the other one
    release?.();
  });

  it("stays although nobody keeps the function that gives it back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seq-lockfile-")); // not in `root`: Windows can't delete a file that stays open
    const path = join(dir, "x.lock");
    lockFile(path);
    setFlagsFromString("--expose_gc");
    const collect = runInNewContext("gc") as () => void;
    for (let i = 0; i < 10; i++) {
      collect();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(ask(path)).toBe("busy");
    if (process.platform !== "win32") rmSync(dir, { recursive: true });
  });

  it("anything but a busy lock is an error: another content, a folder, a missing folder", () => {
    const dir = folder();
    writeFileSync(join(dir, "text"), "this is not a lock file of ours, but some other text".repeat(20));
    mkdirSync(join(dir, "folder"));
    for (const name of ["text", "folder", "no/such/folder"]) {
      const path = join(dir, name);
      expect(() => lockFile(path), name).toThrow(expect.objectContaining({ message: expect.stringContaining(`${path} can't be locked: `), cause: expect.any(Error) }));
    }
  });

  // On Windows `chmod` marks the file as read-only, and that counts for everybody. On Linux and macOS root may write to every file, whatever its mode says. So root
  // gives his rights away for this one call. Stryker runs the tests in threads, and a thread can't do that.
  it.skipIf(isRoot && !isMainThread)("a file that can only be read is not taken for locked", () => {
    const path = join(folder(), "x.lock");
    writeFileSync(path, "");
    chmodSync(path, 0o444);
    if (isRoot) {
      chmodSync(root, 0o755); // so that somebody else gets to the file at all
      process.seteuid?.(NOBODY);
    }
    try {
      expect(() => writeFileSync(path, "x")).toThrow(/EACCES|EPERM/); // it really can only be read
      expect(() => lockFile(path)).toThrow("can't be locked: attempt to write a readonly database");
    } finally {
      if (isRoot) process.seteuid?.(0);
      chmodSync(path, 0o644); // a read-only file could be in the way when the folder is deleted
    }
  });
});
