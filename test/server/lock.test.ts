// Only one server at a time may have a market directory (D58). With real local addresses.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lock, lockAddress } from "../../src/server/lock.js";
import { nodeFs } from "../../src/storage/nodeFs.js";

describe("the lock of a market", () => {
  it("only one server at a time can have a market, and two markets do not disturb each other", async () => {
    const [a, b] = [mkdtempSync(join(tmpdir(), "seq-")), mkdtempSync(join(tmpdir(), "seq-"))];
    const first = await lock(nodeFs, a);
    expect(first.ok).toBe(true);
    expect(await lock(nodeFs, `${a}/`)).toEqual({ ok: false, error: `the market in ${a}/ is already open in another process` });
    const other = await lock(nodeFs, b);
    expect(other.ok).toBe(true);
    if (first.ok) first.value();
    await expect.poll(async () => (await lock(nodeFs, a)).ok).toBe(true);
    if (other.ok) other.value();
    rmSync(a, { recursive: true });
    rmSync(b, { recursive: true });
  });

  it("the lock of a server that was killed does not count", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seq-"));
    const address = lockAddress(dir);
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(address)}, () => console.log("ready"))`]);
    await once(child.stdout, "data");
    expect((await lock(nodeFs, dir)).ok).toBe(false);
    child.kill("SIGKILL");
    await once(child, "exit");
    expect((await lock(nodeFs, dir)).ok).toBe(true);
    rmSync(dir, { recursive: true });
  });

  // A pipe on Windows is not in a directory.
  it.skipIf(process.platform === "win32")("another problem is not taken for a second server", async () => {
    const before = process.env["TMPDIR"];
    process.env["TMPDIR"] = "/there/is/no/such/directory";
    try {
      await expect(lock(nodeFs, "somewhere")).rejects.toThrow(/listen E(?!ADDRINUSE)/);
    } finally {
      if (before === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = before;
    }
  });
});
