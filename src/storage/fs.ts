// FILE SYSTEM INTERFACE (D37). Every file the project touches goes through this, so tests can use
// an in-memory file system that also simulates crashes, and the web app can run without node:fs.

export interface FileSystem {
  /** Whole file as text, or undefined if it does not exist. */
  read(path: string): string | undefined;
  /** Create (or empty) a file. */
  create(path: string): void;
  /** Append text at the end (the file must exist). */
  append(path: string, data: string): void;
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
  mkdir(dir: string): void;
}

export const joinPath = (dir: string, name: string): string => (dir === "" ? name : `${dir}/${name}`);
const dirOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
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
  private readonly dirs = new Set<string>([""]);
  /** Set to make the next fsync / fsyncDir throw (fault injection). */
  failNextFsync = false;

  read(path: string): string | undefined {
    return this.files.get(path)?.data;
  }
  create(path: string): void {
    this.files.set(path, { data: "", synced: 0 });
  }
  append(path: string, data: string): void {
    const f = this.files.get(path);
    if (f === undefined) throw new Error(`append: no such file ${path}`);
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
  mkdir(dir: string): void {
    this.dirs.add(dir);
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
    for (const d of this.dirs) c.dirs.add(d);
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
