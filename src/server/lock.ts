// ONE SERVER PER MARKET (D58). Two servers on the same directory would both append to its log and use every seq twice, and
// recovery would then drop everything after the first double one. So a server listens on a local address
// (a named pipe on Windows, a socket file elsewhere) that belongs to its directory. The operating system takes the address
// back when the process ends, however it ends. A file with a process id would stay behind after a crash, and in a
// container another process soon has the same id.

import { createHash } from "node:crypto";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { err, ok, type Result } from "../domain/types.js";
import type { FileSystem } from "../storage/fs.js";

const WINDOWS = process.platform === "win32";

/** The local address of a market directory. */
export function lockAddress(dir: string): string {
  const full = WINDOWS ? resolve(dir).toLowerCase() : resolve(dir);
  const name = `sequitur-${createHash("sha256").update(full).digest("hex").slice(0, 16)}`;
  return WINDOWS ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

/** Take the market in `dir` for this process, until it ends or calls the function in the result. */
export async function lock(fs: FileSystem, dir: string): Promise<Result<() => void>> {
  const address = lockAddress(dir);
  let server = await listen(address);
  if (server === undefined && !WINDOWS && !(await answers(address))) {
    fs.remove(address); // the socket file of a server that was killed
    server = await listen(address);
  }
  if (server === undefined) return err(`the market in ${dir} is already open in another process`);
  const mine = server;
  return ok(() => void mine.close());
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
