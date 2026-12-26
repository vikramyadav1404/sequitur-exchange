// The order of the calls to the operating system, where a result alone does not show that something is missing (D49, D64).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";
import { afterAll, describe, expect, it, vi } from "vitest";
import { nodeFs } from "../../src/storage/nodeFs.js";
import { writeWhole } from "../../src/storage/fs.js";

const calls: string[] = [];
const names = new Map<number, string>();
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const noted = <A extends unknown[], R>(name: string, call: (...args: A) => R) => (...args: A): R => {
    calls.push(`${name} ${args.filter((a) => typeof a === "string" && a !== "r" && a !== "r+").map((a) => String(a).replace(root, "~")).join(" -> ")}`);
    return call(...args);
  };
  return {
    ...real,
    mkdirSync: noted("mkdir", real.mkdirSync as (...args: unknown[]) => unknown),
    renameSync: noted("rename", real.renameSync),
    openSync: (path: string, flags: string | number) => {
      const fd = real.openSync(path, flags);
      names.set(fd, path.replace(root, "~"));
      return fd;
    },
    fsyncSync: (fd: number) => {
      calls.push(`fsync ${names.get(fd)}`);
      real.fsyncSync(fd);
    },
  };
});

const root = mkdtempSync(join(tmpdir(), "seq-calls-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Everywhere but on Windows, where a directory can't be fsynced (D49). There the same calls are expected without this one. */
const fsyncOfFolder = (dir: string): string[] => (process.platform === "win32" ? [] : [`fsync ${dir}`]);

describe("nodeFs", () => {
  it("mkdir makes the name of every new directory durable, from the top one down, and does nothing for one that is there", () => {
    calls.length = 0;
    nodeFs.mkdir(`${root}/a/b`);
    expect(calls).toEqual(["mkdir ~/a", ...fsyncOfFolder("~"), "mkdir ~/a/b", ...fsyncOfFolder("~/a")]);
    calls.length = 0;
    nodeFs.mkdir(`${root}/a/b`);
    nodeFs.mkdir(`${root}/a`);
    expect(calls).toEqual([]);
  });

  // Stryker runs the tests in threads, and a thread can't change the working directory.
  it.skipIf(!isMainThread)("mkdir works with a relative path and with one level below the top", () => {
    const before = process.cwd();
    process.chdir(root);
    try {
      calls.length = 0;
      nodeFs.mkdir("x/y");
      expect(calls).toEqual(["mkdir x", ...fsyncOfFolder("."), "mkdir x/y", ...fsyncOfFolder("x")]);
      nodeFs.mkdir("/"); // is there
    } finally {
      process.chdir(before);
    }
  });

  it("writeWhole: the content is durable before the name, and the name before it returns", () => {
    calls.length = 0;
    writeWhole(nodeFs, root, "f", (tmp) => nodeFs.create(tmp));
    expect(calls).toEqual(["fsync ~/f.tmp", "rename ~/f.tmp -> ~/f", ...fsyncOfFolder("~")]);
  });
});
