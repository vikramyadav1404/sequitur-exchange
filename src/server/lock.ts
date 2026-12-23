// ONE PROGRAM PER MARKET (D58, D64). Two programs that write to the same directory would use every seq twice, and a recovery
// next to a running server could cut off what the server is just writing. So everything that may change a market takes its
// lock first: `serve`, `recover` and `simulate --dir`.
//
// The lock that counts is on the file `market.lock` in the directory (src/storage/lockFile.ts). It is the same file whatever
// the directory is called: through a link, a mount, or from another container.
// The versions before this one do not know that file. They listen on a local address (a named pipe on Windows, a socket file
// elsewhere) that is made from the path of the directory. So this version takes that address as well, and two versions keep
// each other out, as far as the path and the folder for temporary files are the same.

import { createHash } from "node:crypto";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { err, ok, type Result } from "../domain/types.js";
import { joinPath, type FileSystem } from "../storage/fs.js";
import { lockFile } from "../storage/lockFile.js";
import { LOG_NAME } from "../storage/recovery.js";

export const LOCK_NAME = "market.lock";
const WINDOWS = process.platform === "win32";

/** The local address of a market directory. */
export function lockAddress(dir: string): string {
  const full = WINDOWS ? resolve(dir).toLowerCase() : resolve(dir);
  const name = `sequitur-${createHash("sha256").update(full).digest("hex").slice(0, 16)}`;
  return WINDOWS ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

/**
 * Take the market in `dir` for this process, until it ends or calls the function in the result. The directory is made if
 * there is none. Throws if the lock can't be used at all; then nobody may open the market.
 */
export async function lock(fs: FileSystem, dir: string): Promise<Result<() => void>> {
  const taken = err(`the market in ${dir} is already open in another process`);
  fs.mkdir(dir);
  const release = lockFile(joinPath(dir, LOCK_NAME));
  if (release === undefined) return taken;
  try {
    // With two names in two directories one log would have two locks.
    if (fs.hasOtherName(joinPath(dir, LOG_NAME))) {
      throw new Error(`${joinPath(dir, LOG_NAME)} is a link, or there is a second hard link to it. Then another market could write to the same log. Put a real copy in its place.`);
    }
    // Only now, because two that go for the address of a killed server would take it away from each other (B18).
    const address = await takeAddress(fs, lockAddress(dir));
    if (address !== undefined) {
      return ok(() => {
        address.close();
        release();
      });
    }
  } catch (e) {
    release();
    throw e;
  }
  release();
  return taken;
}

/** Listen on the address, so that older versions see that the market is open. Undefined if it is taken. */
async function takeAddress(fs: FileSystem, address: string): Promise<Server | undefined> {
  const server = await listen(address);
  if (server !== undefined || WINDOWS || (await answers(address))) return server;
  fs.remove(address); // the socket file of a server that was killed
  return listen(address);
}

/** Undefined if the address is taken. */
function listen(address: string): Promise<Server | undefined> {
  return new Promise((done, fail) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (e: NodeJS.ErrnoException) => (e.code === "EADDRINUSE" ? done(undefined) : fail(e)));
    server.listen(address, () => done(server.unref()));
  });
}

function answers(address: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(address);
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });
}
