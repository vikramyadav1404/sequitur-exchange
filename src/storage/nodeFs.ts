// The real file system (Node), behind the FileSystem interface (D37). The only file that imports node:fs.

import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { changedBySomebodyElse, dirOf, type FileSystem, type OpenFile } from "./fs.js";

/** Long files are read and copied in pieces of so many bytes (D66). */
const PIECE = 1 << 20;

function withFile<T>(path: string, flags: string | number, work: (fd: number) => T): T {
  const fd = openSync(path, flags);
  try {
    return work(fd);
  } finally {
    closeSync(fd);
  }
}

function openFile(fd: number): OpenFile {
  const { size } = fstatSync(fd);
  let buffer = Buffer.alloc(0); // used again for every call
  return {
    size,
    read: (from, to) => {
      const length = Math.max(0, Math.min(to, size) - from);
      if (buffer.length < length) buffer = Buffer.allocUnsafe(length);
      let got = 0;
      for (let n = -1; got < length && n !== 0; got += n) n = readSync(fd, buffer, got, length - got, from + got);
      return buffer.subarray(0, got);
    },
  };
}

/** Where the first `length` characters of a text file end, in bytes: at the same number as long as they are ASCII, as in a log. */
function byteLength(path: string, length: number): number {
  const ascii = withFile(path, "r", (fd) => {
    const file = openFile(fd);
    const end = Math.min(length, file.size);
    for (let at = 0; at < end; at += PIECE) {
      const bytes = file.read(at, Math.min(at + PIECE, end));
      for (let i = 0; i < bytes.length; i++) if ((bytes[i] as number) > 0x7f) return undefined;
    }
    return end;
  });
  return ascii ?? Buffer.byteLength(readFileSync(path, "utf8").slice(0, length), "utf8");
}

export const nodeFs: FileSystem = {
  read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
  reading: (path, work) => (existsSync(path) ? withFile(path, "r", (fd) => work(openFile(fd))) : undefined),
  create: (path) => writeFileSync(path, "", "utf8"),
  append: (path, data, at) =>
    // Not with the flag "a": it would make a new file if somebody has deleted this one, and a log would go on without its beginning.
    withFile(path, constants.O_WRONLY | constants.O_APPEND, (fd) => {
      const { size } = fstatSync(fd);
      if (at !== undefined && size !== at) throw changedBySomebodyElse(path, size, at);
      appendFileSync(fd, data, "utf8");
    }),
  truncate: (path, length) => truncateSync(path, byteLength(path, length)),
  rename: (from, to) => renameSync(from, to),
  fsync: (path) => withFile(path, "r+", fsyncSync),
  fsyncDir: (dir) => {
    if (process.platform === "win32") return; // a directory can't be fsynced there (D49)
    withFile(dir === "" ? "." : dir, "r", fsyncSync);
  },
  list: (dir) => (existsSync(dir === "" ? "." : dir) ? readdirSync(dir === "" ? "." : dir).sort() : []),
  remove: (path) => rmSync(path, { force: true }),
  mkdir: (dir) => {
    if (existsSync(dir)) return;
    const above = dirOf(dir) || (dir.startsWith("/") ? "/" : ".");
    nodeFs.mkdir(above);
    mkdirSync(dir, { recursive: true });
    nodeFs.fsyncDir(above); // without this a power cut could take the whole new market
  },
  copyEnd: (from, start, to) => {
    const first = byteLength(from, start);
    withFile(from, "r", (fd) => {
      const file = openFile(fd);
      withFile(to, "w", (copy) => {
        for (let at = first; at < file.size; at += PIECE) writeFileSync(copy, file.read(at, at + PIECE));
      });
    });
  },
  hasOtherName: (path) => {
    const file = lstatSync(path, { throwIfNoEntry: false });
    return file !== undefined && (file.isSymbolicLink() || file.nlink > 1);
  },
};
