import { describe, expect, it } from "vitest";
import { FOLDER, OLD_FOLDER, usualFolder } from "../../src/server/folder.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";

describe("the folder of the market", () => {
  const withMarkets = (...dirs: string[]) => {
    const fs = new MemoryFileSystem();
    for (const dir of dirs) fs.create(`${dir}/log.ndjson`);
    return fs;
  };

  it("is not the one of older versions; a market there is not opened, but the message says how to copy it", () => {
    expect([FOLDER, OLD_FOLDER]).toEqual(["data/market", "data/live"]);
    for (const dirs of [[], [FOLDER], [FOLDER, OLD_FOLDER]]) expect(usualFolder(withMarkets(...dirs))).toEqual({ ok: true, value: FOLDER });
    const fs = withMarkets(OLD_FOLDER);
    const [unix, windows] = [usualFolder(fs, false), usualFolder(fs, true)];
    expect(unix).toMatchObject({ ok: false, error: expect.stringContaining("copy it:   cp -r data/live data/market\n") });
    expect(windows).toMatchObject({ ok: false, error: expect.stringContaining("copy it:   Copy-Item data/live data/market -Recurse\n") });
    expect(windows).toMatchObject({ error: expect.stringMatching(/ npm run serve -- --dir data\/market$/) });
    expect(fs.list(FOLDER)).toEqual([]);
  });
});
