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
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { changedBySomebodyElse, dirOf, type FileSystem } from "./fs.js";

function withFile(path: string, flags: string | number, work: (fd: number) => void): void {
  const fd = openSync(path, flags);
  try {
    work(fd);
  } finally {
    closeSync(fd);
  }
}

/** Where the first `length` characters of a text file end, in bytes. */
const byteLength = (bytes: Buffer, length: number): number => Buffer.byteLength(bytes.toString("utf8").slice(0, length), "utf8");

export const nodeFs: FileSystem = {
  read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
  create: (path) => writeFileSync(path, "", "utf8"),
  append: (path, data, at) =>
    // Not with the flag "a": it would make a new file if somebody has deleted this one, and a log would go on without its beginning.
    withFile(path, constants.O_WRONLY | constants.O_APPEND, (fd) => {
      const { size } = fstatSync(fd);
      if (at !== undefined && size !== at) throw changedBySomebodyElse(path, size, at);
      appendFileSync(fd, data, "utf8");
    }),
  truncate: (path, length) => truncateSync(path, byteLength(readFileSync(path), length)),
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
    const bytes = readFileSync(from);
    writeFileSync(to, bytes.subarray(byteLength(bytes, start)));
  },
  hasOtherName: (path) => {
    const file = lstatSync(path, { throwIfNoEntry: false });
    return file !== undefined && (file.isSymbolicLink() || file.nlink > 1);
  },
};
