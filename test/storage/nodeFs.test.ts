// The durable exchange on the real file system (D37): the same steps as on the in-memory one.

import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { nodeFs } from "../../src/storage/nodeFs.js";
import { DamagedLogError, LOG_NAME, recover } from "../../src/storage/recovery.js";
import { snapshotName } from "../../src/storage/snapshot.js";
import { buy, sell } from "../support/builders.js";
import { linkToFile, linkToFolder, WINDOWS } from "../support/links.js";

const root = mkdtempSync(join(tmpdir(), "seq-nodefs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

describe("nodeFs", () => {
  it("runs, recovers from a snapshot, and sets a snapshot beyond a torn log aside", () => {
    const dir = join(root, "run").replaceAll("\\", "/");
    const open = () => DurableExchange.open(nodeFs, dir, new FakeClock(), { durability: { kind: "per-event" } });
    const first = open();
    first.submit(buy(1, 100, 3));
    first.snapshot();
    first.submit(sell(2, 100, 1));
    first.snapshot();
    const second = open();
    expect([second.recovered.from, stateHash(second.current())]).toEqual([snapshotName(2), stateHash(first.current())]);
    nodeFs.truncate(`${dir}/${LOG_NAME}`, (nodeFs.read(`${dir}/${LOG_NAME}`) as string).length - 1);
    expect(() => recover(nodeFs, dir)).toThrow(DamagedLogError); // the snapshot says that event 2 was complete (D63)
    expect(nodeFs.list(dir)).toEqual([LOG_NAME, snapshotName(1), snapshotName(2)]);
    expect(recover(nodeFs, dir, { acceptLoss: true })).toMatchObject({ from: snapshotName(1), replayed: 0, state: { lastSeq: 1 } });
    expect(nodeFs.list(dir)).toEqual(["log.cut-000000000002", LOG_NAME, snapshotName(1), `${snapshotName(2)}.stale`]);
  });

  it("fsyncDir reports a missing directory, except on Windows, where a directory can't be fsynced", () => {
    const missing = join(root, "missing");
    vi.stubGlobal("process", { ...process, platform: "linux" });
    expect(() => nodeFs.fsyncDir(missing)).toThrow("ENOENT");
    vi.stubGlobal("process", { ...process, platform: "win32" });
    expect(() => nodeFs.fsyncDir(missing)).not.toThrow();
  });

  it("append never makes a file, and with a length it writes only to a file that has exactly this length (D64)", () => {
    const path = join(root, "append");
    expect(() => nodeFs.append(path, "x")).toThrow("ENOENT");
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, "abc");
    nodeFs.append(path, "d", 3);
    for (const at of [0, 3, 5]) expect(() => nodeFs.append(path, "e", at)).toThrow(`${path} has 4 bytes instead of ${at}: somebody else has changed it. Nothing was written.`);
    nodeFs.append(path, "e");
    expect(readFileSync(path, "utf8")).toBe("abcde");
  });

  it("a server whose log is deleted or changed stops at the next command, and does not write to it (B19)", () => {
    for (const [name, harm] of [
      ["deleted", (log: string) => rmSync(log)],
      ["longer", (log: string) => appendFileSync(log, "x")],
      ["emptied", (log: string) => writeFileSync(log, "")],
    ] as const) {
      const dir = join(root, name).replaceAll("\\", "/");
      const ex = DurableExchange.open(nodeFs, dir, new FakeClock(), { durability: { kind: "per-event" } });
      ex.submit(buy(1, 100, 1));
      const log = `${dir}/${LOG_NAME}`;
      harm(log);
      const after = nodeFs.read(log);
      expect(() => ex.submit(buy(2, 100, 1)), name).toThrow(/ENOENT|somebody else has changed it/);
      expect(nodeFs.read(log), name).toBe(after);
      expect(() => ex.submit(buy(3, 100, 1)), name).toThrow("the exchange stopped after an error");
    }
  });

  it("copyEnd copies the bytes as they are, also the ones that are no text", () => {
    const [from, to] = [join(root, "from"), join(root, "to")];
    const bytes = Buffer.from([0x61, 0x62, 0xff, 0x00, 0xc3, 0x0a, 0x80, 0xed, 0xa0, 0x80]);
    writeFileSync(from, bytes);
    writeFileSync(to, "something longer that was there before");
    nodeFs.copyEnd(from, 2, to);
    expect(readFileSync(to)).toEqual(bytes.subarray(2));
    writeFileSync(from, "\u00e9\u20acab"); // two characters of two and three bytes
    nodeFs.copyEnd(from, 2, to);
    expect(readFileSync(to, "utf8")).toBe("ab");
  });

  it("a damaged log is kept byte for byte, and the old one can be put together again", () => {
    const dir = join(root, "bytes").replaceAll("\\", "/");
    const ex = DurableExchange.open(nodeFs, dir, new FakeClock(), { durability: { kind: "per-event" } });
    for (let i = 1; i <= 4; i++) ex.submit(buy(i, 100, 1));
    const log = `${dir}/${LOG_NAME}`;
    const old = readFileSync(log);
    old.set([0xff, 0xfe, 0x00, 0xc0], old.indexOf('"seq":2'));
    writeFileSync(log, old);
    expect(() => recover(nodeFs, dir)).toThrow(DamagedLogError);
    expect(readFileSync(log)).toEqual(old);
    const r = recover(nodeFs, dir, { acceptLoss: true });
    expect([r.events.length, r.keptIn]).toEqual([1, "log.cut-000000000002"]);
    expect(Buffer.concat([readFileSync(log), readFileSync(`${dir}/${r.keptIn}`)])).toEqual(old);
  });

  it("hasOtherName finds hard links and symbolic links", () => {
    const [a, b, c] = [join(root, "one"), join(root, "two"), join(root, "three")];
    expect(nodeFs.hasOtherName(a)).toBe(false); // there is no such file
    writeFileSync(a, "");
    expect(nodeFs.hasOtherName(a)).toBe(false);
    linkSync(a, b);
    expect([nodeFs.hasOtherName(a), nodeFs.hasOtherName(b)]).toEqual([true, true]);
    rmSync(b);
    if (WINDOWS) {
      mkdirSync(b);
      linkToFolder(b, c); // everybody can make this one; the one to a file has a test of its own
    } else symlinkSync(a, c);
    expect([nodeFs.hasOtherName(a), nodeFs.hasOtherName(c)]).toEqual([false, true]); // the link knows its target, not the other way round
    unlinkSync(c);
  });

  it("hasOtherName finds a symbolic link to a file, also on Windows", (test) => {
    const [file, link] = [join(root, "file"), join(root, "link")];
    writeFileSync(file, "");
    linkToFile(test, file, link);
    expect([nodeFs.hasOtherName(file), nodeFs.hasOtherName(link)]).toEqual([false, true]);
  });

  it("a new file never goes through a link, also where the system has no flag for that, as on Windows (B52)", async () => {
    vi.resetModules();
    vi.doMock("node:fs", async (original) => {
      const real = await original<typeof import("node:fs")>();
      return { ...real, constants: { ...real.constants, O_NOFOLLOW: undefined } };
    });
    const { nodeFs: withoutFlag } = await import("../../src/storage/nodeFs.js");
    vi.doUnmock("node:fs");
    const [folder, link, source] = [join(root, "behind"), join(root, "in-the-way"), join(root, "source")];
    mkdirSync(folder);
    writeFileSync(source, "abc");
    linkToFolder(folder, link);
    for (const fs of [nodeFs, withoutFlag]) {
      expect(() => fs.create(link)).toThrow("ELOOP");
      expect(() => fs.copyEnd(source, 0, link)).toThrow("ELOOP");
      const own = join(folder, "own");
      fs.create(own);
      fs.copyEnd(source, 1, own); // a file that is there and is no link is written anew
      expect([readdirSync(folder), readFileSync(own, "utf8")]).toEqual([["own"], "bc"]);
      rmSync(own);
    }
    unlinkSync(link);
  });
});
