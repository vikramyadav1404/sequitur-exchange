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
    expect(windows).toMatchObject({ error: expect.stringMatching(/^the market in data\/live is from an older version\. .* npm run serve -- --dir data\/market$/s) });
    expect(fs.list(FOLDER)).toEqual([]);
  });

  it("the message has the copy command of the system that the server runs on", () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    const on = (platform: string) => {
      Object.defineProperty(process, "platform", { ...real, value: platform });
      return usualFolder(withMarkets(OLD_FOLDER));
    };
    try {
      expect(["win32", "linux", "darwin"].map(on)).toEqual([true, false, false].map((windows) => usualFolder(withMarkets(OLD_FOLDER), windows)));
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });
});
