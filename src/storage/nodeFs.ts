// The real file system (Node), behind the FileSystem interface (D37). The only file that imports node:fs.

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import type { FileSystem } from "./fs.js";

function fsyncPath(path: string, flags: string): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const nodeFs: FileSystem = {
  read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
  create: (path) => writeFileSync(path, "", "utf8"),
  append: (path, data) => appendFileSync(path, data, "utf8"),
  truncate: (path, length) => truncateSync(path, Buffer.byteLength((readFileSync(path, "utf8") as string).slice(0, length), "utf8")),
  rename: (from, to) => renameSync(from, to),
  fsync: (path) => fsyncPath(path, "r+"),
  fsyncDir: (dir) => {
    if (process.platform === "win32") return; // Windows refuses to fsync a directory (D49)
    fsyncPath(dir === "" ? "." : dir, "r");
  },
  list: (dir) => (existsSync(dir === "" ? "." : dir) ? readdirSync(dir === "" ? "." : dir).sort() : []),
  remove: (path) => rmSync(path, { force: true }),
  mkdir: (dir) => mkdirSync(dir, { recursive: true }),
};
