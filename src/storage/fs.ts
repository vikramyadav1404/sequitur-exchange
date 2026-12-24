// FILE SYSTEM INTERFACE (D37). Every file the project touches goes through this, so tests can use
// an in-memory file system that also simulates crashes, and the web app can run without node:fs.

/** A file that is open for reading. */
export interface OpenFile {
  /** In bytes, when it was opened. */
  readonly size: number;
  /** The bytes from `from` up to `to`, or to the end of the file. They are only good until the next call. */
  read(from: number, to: number): Uint8Array;
}

/** A text as if it were a file. */
export function textFile(text: string): OpenFile {
  const bytes = new TextEncoder().encode(text);
  return { size: bytes.length, read: (from, to) => bytes.subarray(from, to) };
}

export interface FileSystem {
  /** Whole file as text, or undefined if it does not exist. Not for a file that can become very long, like a log (D66). */
  read(path: string): string | undefined;
  /** Open a file as long as `work` runs, and return its result; undefined if there is no such file. */
  reading<T>(path: string, work: (file: OpenFile) => T): T | undefined;
  /** Create (or empty) a file. */
  create(path: string): void;
  /**
   * Append text at the end. The file must exist. `at` is the length that it should have: with another one somebody else has
   * changed it, so nothing is written and this throws (D64).
   */
  append(path: string, data: string, at?: number): void;
  /** Cut the file to `length` characters. */
  truncate(path: string, length: number): void;
  /** Atomically replace `to` with `from`. */
  rename(from: string, to: string): void;
  /** Make the file's current content durable. Throws on failure (callers treat that as fatal). */
  fsync(path: string): void;
  /** Make the directory's entries (created/renamed names) durable. Throws on failure. */
  fsyncDir(dir: string): void;
  /** Names (not paths) in a directory; empty if it does not exist. */
  list(dir: string): string[];
  remove(path: string): void;
  /** Make a directory, and the ones above it, if they are not there yet. Their names are durable then. */
  mkdir(dir: string): void;
  /** Copy everything behind the first `start` characters of `from` to the file `to`, byte for byte. */
  copyEnd(from: string, start: number, to: string): void;
  /** Can this file be reached under a second name, too (a symbolic or a hard link)? */
  hasOtherName(path: string): boolean;
}

/** Write a file so that it has its name only when all of it is on the disk: temp file -> fsync -> rename -> fsync the directory. */
export function writeWhole(fs: FileSystem, dir: string, name: string, fill: (tmp: string) => void): void {
  const tmp = joinPath(dir, `${name}.tmp`);
  fill(tmp);
  fs.fsync(tmp);
  fs.rename(tmp, joinPath(dir, name));
  fs.fsyncDir(dir);
}

export const changedBySomebodyElse = (path: string, size: number, at: number): Error =>
  new Error(`${path} has ${size} bytes instead of ${at}: somebody else has changed it. Nothing was written.`);

export const joinPath = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);
export const dirOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

type MemFile = { data: string; synced: number }; // `synced` = how many leading chars are durable

/**
 * In-memory file system with a simple crash model, for tests and the browser.
 * - File content is durable only up to the last `fsync` of that file.
 * - A created or renamed name is durable only after `fsyncDir` of its directory.
 * `crash(keep)` throws away everything that was not durable: each file keeps its synced prefix plus
 * `keep(path, unsyncedLength)` more characters (a torn write), and names go back to the last
 * synced directory listing.
 */
export class MemoryFileSystem implements FileSystem {
  private files = new Map<string, MemFile>();
  private durableNames = new Map<string, MemFile>(); // path -> file object, as of the last fsyncDir
  /** Set to make the next fsync / fsyncDir throw (fault injection). */
  failNextFsync = false;

  read(path: string): string | undefined {
    return this.files.get(path)?.data;
  }
  reading<T>(path: string, work: (file: OpenFile) => T): T | undefined {
    const text = this.read(path);
    return text === undefined ? undefined : work(textFile(text));
  }
  create(path: string): void {
    this.files.set(path, { data: "", synced: 0 });
  }
  append(path: string, data: string, at?: number): void {
    const f = this.files.get(path);
    if (f === undefined) throw new Error(`append: no such file ${path}`);
    if (at !== undefined && f.data.length !== at) throw changedBySomebodyElse(path, f.data.length, at);
    f.data += data;
  }
  truncate(path: string, length: number): void {
    const f = this.files.get(path);
    if (f === undefined) throw new Error(`truncate: no such file ${path}`);
    f.data = f.data.slice(0, length);
    f.synced = Math.min(f.synced, length);
  }
  rename(from: string, to: string): void {
    const f = this.files.get(from);
    if (f === undefined) throw new Error(`rename: no such file ${from}`);
    this.files.delete(from);
    this.files.set(to, f);
  }
  fsync(path: string): void {
    this.maybeFail(`fsync ${path}`);
    const f = this.files.get(path);
    if (f === undefined) throw new Error(`fsync: no such file ${path}`);
    f.synced = f.data.length;
  }
  fsyncDir(dir: string): void {
    this.maybeFail(`fsyncDir ${dir}`);
    for (const p of [...this.durableNames.keys()]) if (dirOf(p) === dir) this.durableNames.delete(p);
    for (const [p, f] of this.files) if (dirOf(p) === dir) this.durableNames.set(p, f);
  }
  list(dir: string): string[] {
    return [...this.files.keys()].filter((p) => dirOf(p) === dir).map(nameOf).sort();
  }
  remove(path: string): void {
    this.files.delete(path);
  }
  /** Directories exist implicitly here (a path's directory is the part before the last "/"). */
  mkdir(_dir: string): void {}
  copyEnd(from: string, start: number, to: string): void {
    const f = this.files.get(from);
    if (f === undefined) throw new Error(`copyEnd: no such file ${from}`);
    this.files.set(to, { data: f.data.slice(start), synced: 0 });
  }
  hasOtherName(_path: string): boolean {
    return false;
  }

  /** Simulate a power cut. `keep(path, n)` = how many of the n unsynced chars survive (0..n). */
  crash(keep: (path: string, unsynced: number) => number = () => 0): void {
    const next = new Map<string, MemFile>();
    for (const [p, f] of this.durableNames) {
      const extra = f.data.length - f.synced;
      const k = Math.max(0, Math.min(extra, keep(p, extra)));
      const data = f.data.slice(0, f.synced + k);
      next.set(p, { data, synced: data.length });
    }
    this.files = next;
    this.durableNames = new Map(next);
  }

  /** A deep copy (fault-injection tests corrupt copies). */
  copy(): MemoryFileSystem {
    const c = new MemoryFileSystem();
    const map = new Map<MemFile, MemFile>();
    const dup = (f: MemFile) => map.get(f) ?? (map.set(f, { ...f }), map.get(f) as MemFile);
    for (const [p, f] of this.files) c.files.set(p, dup(f));
    for (const [p, f] of this.durableNames) c.durableNames.set(p, dup(f));
    return c;
  }

  /** Overwrite one character (fault injection: a flipped byte). */
  corrupt(path: string, at: number, ch: string): void {
    const f = this.files.get(path);
    if (f === undefined || at < 0 || at >= f.data.length) return;
    f.data = f.data.slice(0, at) + ch + f.data.slice(at + 1);
  }

  private maybeFail(what: string): void {
    if (this.failNextFsync) {
      this.failNextFsync = false;
      throw new Error(`injected fsync failure: ${what}`);
    }
  }
}
