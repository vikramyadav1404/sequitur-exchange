// WHERE THE SERVER KEEPS ITS MARKET (D59). The versions before this one keep it in data/live, and they cut a log at the first
// record that has a ref (BUG_DIARY B11). So this version has a folder of its own: going back to an older one never harms
// the new market, and the old market stays as it was.

import { err, ok, type Result } from "../domain/types.js";
import { joinPath, type FileSystem } from "../storage/fs.js";
import { LOG_NAME } from "../storage/recovery.js";

export const FOLDER = "data/market";
export const OLD_FOLDER = "data/live";

/** The folder to use if nobody names one. If there is only an old market, the error says how to go on with it. */
export function usualFolder(fs: FileSystem, windows = process.platform === "win32"): Result<string> {
  const hasMarket = (dir: string) => fs.read(joinPath(dir, LOG_NAME)) !== undefined;
  if (hasMarket(FOLDER) || !hasMarket(OLD_FOLDER)) return ok(FOLDER);
  const copy = windows ? `Copy-Item ${OLD_FOLDER} ${FOLDER} -Recurse` : `cp -r ${OLD_FOLDER} ${FOLDER}`;
  return err(
    `the market in ${OLD_FOLDER} is from an older version. This one keeps its market in ${FOLDER}, so that the older one never opens it.\n` +
      `  To go on with the old market, copy it:   ${copy}\n` +
      `  To start a new one:                      npm run serve -- --dir ${FOLDER}`,
  );
}
