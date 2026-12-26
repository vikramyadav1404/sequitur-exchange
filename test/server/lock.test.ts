// Only one server at a time may have a market directory (D58, D64). With real local addresses and real files.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lock, LOCK_NAME, lockAddress } from "../../src/server/lock.js";
import { nodeFs } from "../../src/storage/nodeFs.js";
import { linkToFile, linkToFolder, WINDOWS } from "../support/links.js";

describe("the lock of a market", () => {
  it("only one server at a time can have a market, and two markets do not disturb each other", async () => {
    const [a, b] = [mkdtempSync(join(tmpdir(), "seq-")), mkdtempSync(join(tmpdir(), "seq-"))];
    const first = await lock(nodeFs, a);
    expect(first.ok).toBe(true);
    expect(await lock(nodeFs, `${a}/`)).toEqual({ ok: false, error: `the market in ${a}/ is already open in another process` });
    const other = await lock(nodeFs, b);
    expect(other.ok).toBe(true);
    if (first.ok) first.value();
    const releases: (() => void)[] = [];
    await expect
      .poll(async () => {
        const again = await lock(nodeFs, a);
        if (again.ok) releases.push(again.value);
        return again.ok;
      })
      .toBe(true);
    if (other.ok) other.value();
    for (const release of releases) release(); // Windows does not delete a folder with a file that is open
    rmSync(a, { recursive: true });
    rmSync(b, { recursive: true });
  });

  it("the address is the one that older versions use; with another one they would not see that the market is open", () => {
    if (process.platform === "win32") expect(lockAddress("C:\\srv\\Market\\")).toBe("\\\\.\\pipe\\sequitur-8de35f85b5fe6004");
    else expect(lockAddress("/srv/other/../market/")).toBe(join(tmpdir(), "sequitur-6eba698d63b6c1fa.sock"));
  });

  it("the lock of a server that was killed does not count", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seq-"));
    const address = lockAddress(dir);
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(address)}, () => console.log("ready"))`]);
    await once(child.stdout, "data");
    expect((await lock(nodeFs, dir)).ok).toBe(false);
    child.kill("SIGKILL");
    await once(child, "exit");
    const mine = await lock(nodeFs, dir);
    expect(mine.ok).toBe(true);
    if (mine.ok) mine.value();
    rmSync(dir, { recursive: true });
  });

  // It takes away the directory in which the address would be. On Windows the address is the name of a pipe, which is in no directory. There a pipe can only fail
  // because its name is no good, and ours is always the same kind of name, or because it is taken, and that is the answer "already open". So there is nothing to try.
  // That a lock file which can't be used is an error is tried on Windows, too: the last test here, and the ones in test/storage/lockFile.test.ts.
  it.skipIf(process.platform === "win32")("another problem is not taken for a second server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seq-"));
    const before = process.env["TMPDIR"];
    process.env["TMPDIR"] = "/there/is/no/such/directory";
    try {
      await expect(lock(nodeFs, dir)).rejects.toThrow(/listen E(?!ADDRINUSE)/);
    } finally {
      if (before === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = before;
    }
    const again = await lock(nodeFs, dir); // the refusal has given everything back
    expect(again.ok).toBe(true);
    if (again.ok) again.value();
    rmSync(dir, { recursive: true });
  });

  it("another name for the directory does not help, and neither does another place for temporary files (B17)", async () => {
    const base = mkdtempSync(join(tmpdir(), "seq-"));
    const [dir, link, other] = [join(base, "market"), join(base, "link"), join(base, "tmp")];
    mkdirSync(other);
    const first = await lock(nodeFs, dir); // makes the directory
    expect([first.ok, readdirSync(dir)]).toEqual([true, [LOCK_NAME]]);
    symlinkSync(dir, link, "junction"); // on Windows a junction needs no special rights
    const taken = (name: string) => ({ ok: false, error: `the market in ${name} is already open in another process` });
    expect(await lock(nodeFs, link)).toEqual(taken(link));
    const variables = ["TMPDIR", "TEMP", "TMP"];
    const before = variables.map((v) => process.env[v]);
    try {
      for (const v of variables) process.env[v] = other;
      if (process.platform !== "win32") expect(lockAddress(dir).startsWith(other)).toBe(true); // the old address alone would say yes. (On Windows it does not depend on this folder)
      expect(await lock(nodeFs, dir)).toEqual(taken(dir));
    } finally {
      variables.forEach((v, i) => (before[i] === undefined ? delete process.env[v] : (process.env[v] = before[i])));
    }
    if (first.ok) first.value();
    const again = await lock(nodeFs, link);
    expect(again.ok).toBe(true);
    if (again.ok) again.value();
    rmSync(base, { recursive: true });
  });

  it("a market whose log is a link, or has a second hard link, is not opened: the other name could be in another market (B17)", async () => {
    const base = mkdtempSync(join(tmpdir(), "seq-"));
    const [a, b] = [join(base, "a"), join(base, "b")];
    for (const dir of [a, b]) mkdirSync(dir);
    const log = (dir: string) => join(dir, "log.ndjson");
    writeFileSync(log(a), "");
    linkSync(log(a), log(b));
    const problem = (dir: string) => `${dir}/log.ndjson is a link, or there is a second hard link to it. Then another market could write to the same log. Put a real copy in its place.`;
    for (const dir of [a, b]) await expect(lock(nodeFs, dir)).rejects.toThrow(problem(dir));
    rmSync(log(b));
    const first = await lock(nodeFs, a); // the refusals have given everything back
    expect(first.ok).toBe(true);
    if (WINDOWS) linkToFolder(a, log(b)); // everybody can make this one; the one to a file has a test of its own
    else symlinkSync(log(a), log(b));
    await expect(lock(nodeFs, b)).rejects.toThrow(problem(b));
    unlinkSync(log(b));
    copyFileSync(log(a), log(b)); // a real copy is a market of its own
    const second = await lock(nodeFs, b);
    expect(second.ok).toBe(true);
    if (first.ok) first.value();
    if (second.ok) second.value();
    rmSync(base, { recursive: true });
  });

  it("a market whose log is a symbolic link to the log of another one is not opened, also on Windows (B17)", async (test) => {
    const base = mkdtempSync(join(tmpdir(), "seq-"));
    test.onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const [a, b] = [join(base, "a"), join(base, "b")];
    for (const dir of [a, b]) mkdirSync(dir);
    writeFileSync(join(a, "log.ndjson"), "");
    linkToFile(test, join(a, "log.ndjson"), join(b, "log.ndjson"));
    await expect(lock(nodeFs, b)).rejects.toThrow(`${b}/log.ndjson is a link, or there is a second hard link to it.`);
    const first = await lock(nodeFs, a); // the one that it points to is a market like any other
    expect(first.ok).toBe(true);
    if (first.ok) first.value();
  });

  it("if two servers start at the same moment after one was killed, one of them gets the market (B18)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seq-"));
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(lockAddress(dir))}, () => console.log("ready"))`]);
    await once(child.stdout, "data");
    child.kill("SIGKILL"); // its socket file stays behind, and both find it
    await once(child, "exit");
    const both = await Promise.all([lock(nodeFs, dir), lock(nodeFs, dir)]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    await once(connect(lockAddress(dir)), "connect"); // the one that got nothing has not taken the address away from the other
    for (const r of both) if (r.ok) r.value();
    rmSync(dir, { recursive: true });
  });

  it("a lock file that can't be used is an error, and never taken for a market that is free", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seq-"));
    mkdirSync(join(dir, LOCK_NAME));
    await expect(lock(nodeFs, dir)).rejects.toThrow(`${dir}/${LOCK_NAME} can't be locked: `);
    rmSync(join(dir, LOCK_NAME), { recursive: true });
    const r = await lock(nodeFs, dir);
    expect(r.ok).toBe(true);
    if (r.ok) r.value();
    rmSync(dir, { recursive: true });
  });
});
