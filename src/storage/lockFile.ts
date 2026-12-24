// A LOCK OF THE OPERATING SYSTEM ON A FILE (D64). The kernel ties it to the file itself, not to its name, and takes it back
// when the process ends, however it ends. So it holds through links, mounts and containers, and nothing has to be cleaned up
// after a crash.
//
// Node has no function for such a lock. But SQLite is built into Node, and it takes one on its database file: fcntl on Linux
// and macOS, LockFileEx on Windows. An exclusive transaction that is never finished holds it. Nothing is ever written: the
// file stays empty.
//
// What to know about it:
//   - It only keeps out programs that ask for it, too.
//   - On Linux and macOS it is gone as soon as this process closes any other descriptor of the file. So nothing here may open
//     the lock file in another way, not even to read it.
//   - Whoever deletes the file makes room for a second lock on a new file. The log writer notices the second program then
//     (FileLogWriter).
//   - On a network drive it is only as good as the locks of that drive.

import { DatabaseSync } from "node:sqlite";
import { makePrivate, othersCanRead } from "./nodeFs.js";

const BUSY = 5; // SQLITE_BUSY
/** How long to wait for a process that is just ending. Windows may need a moment to take the lock of a killed one back. */
const PATIENCE_MS = 1_000;

/** Locks that this process holds. A database that nobody refers to would be closed by the garbage collector, and its lock with it. */
const held = new Set<DatabaseSync>();

/** Lock the file (it is made if there is none). Returns a function that gives it back, or undefined if somebody else has it. */
export function lockFile(path: string): (() => void) | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { timeout: PATIENCE_MS });
    db.exec("PRAGMA journal_mode = MEMORY"); // no second file next to it
    db.exec("BEGIN EXCLUSIVE");
    db.exec("PRAGMA user_version = 1"); // fails if the file can only be read: then the line before has locked nothing
  } catch (e) {
    db?.close();
    const { errcode = 0, message } = e as Error & { errcode?: number };
    if ((errcode & 0xff) === BUSY) return undefined;
    throw new Error(`${path} can't be locked: ${message}`, { cause: e });
  }
  // Whoever can read the file can lock it as well, and then this market would not start. (This does not open the file.)
  if (othersCanRead(path)) makePrivate(path);
  const mine = db;
  held.add(mine);
  return () => {
    if (held.delete(mine)) mine.close();
  };
}
