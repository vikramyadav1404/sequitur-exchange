// The lock of the operating system on a file (D64), with real files and a second process.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterAll, describe, expect, it } from "vitest";
import { lockFile } from "../../src/storage/lockFile.js";

const root = mkdtempSync(join(tmpdir(), "seq-lockfile-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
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
    const path = join(folder(), "x.lock");
    const child = await holder(path);
    spawn(process.execPath, ["-e", `setTimeout(() => process.kill(${child.pid}, "SIGKILL"), 200)`], { stdio: "ignore" });
    const release = lockFile(path);
    expect(release).toBeTypeOf("function");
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

  // The administrator may write to every file, and Windows has other rights.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a file that can only be read is not taken for locked", () => {
    const path = join(folder(), "x.lock");
    writeFileSync(path, "");
    chmodSync(path, 0o444);
    expect(() => lockFile(path)).toThrow("can't be locked: attempt to write a readonly database");
  });
});
