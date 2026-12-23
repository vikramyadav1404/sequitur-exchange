// The durable exchange on the real file system (D37): the same steps as on the in-memory one.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { nodeFs } from "../../src/storage/nodeFs.js";
import { LOG_NAME, recover } from "../../src/storage/recovery.js";
import { snapshotName } from "../../src/storage/snapshot.js";
import { buy, sell } from "../support/builders.js";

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
    expect(recover(nodeFs, dir)).toMatchObject({ from: snapshotName(1), replayed: 0, state: { lastSeq: 1 } });
    expect(nodeFs.list(dir)).toEqual([LOG_NAME, snapshotName(1), `${snapshotName(2)}.stale`]);
  });

  it("fsyncDir reports a missing directory, except on Windows, where a directory can't be fsynced", () => {
    const missing = join(root, "missing");
    vi.stubGlobal("process", { ...process, platform: "linux" });
    expect(() => nodeFs.fsyncDir(missing)).toThrow("ENOENT");
    vi.stubGlobal("process", { ...process, platform: "win32" });
    expect(() => nodeFs.fsyncDir(missing)).not.toThrow();
  });
});
