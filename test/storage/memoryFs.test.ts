// The in-memory file system's own behaviour, including its crash model (D37). The fault-injection
// properties are only as good as this model, so it is tested on its own.

import { describe, expect, it } from "vitest";
import { joinPath, MemoryFileSystem } from "../../src/storage/fs.js";

describe("MemoryFileSystem", () => {
  it("joinPath leaves a bare name alone in the root directory", () => {
    expect(joinPath("", "a.log")).toBe("a.log");
    expect(joinPath("d", "a.log")).toBe("d/a.log");
  });

  it("create, append, read, truncate, remove, and list only the names of one directory", () => {
    const fs = new MemoryFileSystem();
    fs.mkdir("d");
    fs.create("d/a");
    fs.append("d/a", "hello");
    fs.create("d/b");
    fs.create("e/c");
    fs.create("top");
    expect(fs.read("d/a")).toBe("hello");
    fs.truncate("d/a", 2);
    expect(fs.read("d/a")).toBe("he");
    expect(fs.list("d")).toEqual(["a", "b"]);
    expect(fs.list("")).toEqual(["top"]);
    fs.remove("d/b");
    expect(fs.list("d")).toEqual(["a"]);
    expect(fs.read("missing")).toBeUndefined();
  });

  it("operations on a missing file throw with the path", () => {
    const fs = new MemoryFileSystem();
    expect(() => fs.append("x", "1")).toThrow("append: no such file x");
    expect(() => fs.truncate("x", 0)).toThrow("truncate: no such file x");
    expect(() => fs.rename("x", "y")).toThrow("rename: no such file x");
    expect(() => fs.fsync("x")).toThrow("fsync: no such file x");
  });

  it("list is sorted whatever order files were created in", () => {
    const fs = new MemoryFileSystem();
    for (const n of ["c", "a", "b"]) fs.create(`d/${n}`);
    expect(fs.list("d")).toEqual(["a", "b", "c"]);
  });

  it("fsyncDir of one directory leaves the durable names of another directory alone", () => {
    const fs = new MemoryFileSystem();
    fs.create("a/x");
    fs.fsyncDir("a");
    fs.create("b/y");
    fs.fsyncDir("b");
    fs.crash();
    expect([fs.list("a"), fs.list("b")]).toEqual([["x"], ["y"]]);
  });

  it("rename moves the file: the old name is gone", () => {
    const fs = new MemoryFileSystem();
    fs.create("a");
    fs.append("a", "1");
    fs.rename("a", "b");
    expect([fs.read("a"), fs.read("b")]).toEqual([undefined, "1"]);
  });

  it("crash keeps only fsynced content of names made durable by fsyncDir, plus a torn tail", () => {
    const fs = new MemoryFileSystem();
    fs.create("d/a");
    fs.append("d/a", "12345");
    fs.fsync("d/a");
    fs.append("d/a", "6789");
    fs.create("d/new"); // never fsyncDir'ed after this
    fs.fsyncDir("x"); // another directory: does not make d/* durable
    const lost = fs.copy();
    lost.crash();
    expect(lost.list("d")).toEqual([]);
    fs.fsyncDir("d");
    fs.create("d/later");
    const c1 = fs.copy();
    c1.crash();
    expect([c1.list("d"), c1.read("d/a")]).toEqual([["a", "new"], "12345"]);
    const c2 = fs.copy();
    c2.crash((_p, unsynced) => unsynced - 1);
    expect(c2.read("d/a")).toBe("12345678");
    const c3 = fs.copy();
    c3.crash(() => 99);
    expect(c3.read("d/a")).toBe("123456789");
    const c4 = fs.copy();
    c4.crash(() => -5);
    expect(c4.read("d/a")).toBe("12345");
  });

  it("a rename is durable only after fsyncDir; truncate also lowers what is synced", () => {
    const fs = new MemoryFileSystem();
    fs.create("d/t");
    fs.append("d/t", "abc");
    fs.fsync("d/t");
    fs.fsyncDir("d");
    fs.rename("d/t", "d/f");
    const before = fs.copy();
    before.crash();
    expect(before.list("d")).toEqual(["t"]);
    fs.fsyncDir("d");
    fs.truncate("d/f", 1);
    fs.append("d/f", "zz");
    const after = fs.copy();
    after.crash();
    expect([after.list("d"), after.read("d/f")]).toEqual([["f"], "a"]);
  });

  it("copy is independent; corrupt changes one char in range and ignores out-of-range offsets", () => {
    const fs = new MemoryFileSystem();
    fs.mkdir("d");
    fs.create("d/a");
    fs.append("d/a", "abcd");
    const c = fs.copy();
    c.corrupt("d/a", 0, "W");
    c.corrupt("d/a", 1, "X");
    c.corrupt("d/a", -1, "Y");
    c.corrupt("d/a", 4, "Z");
    c.corrupt("nope", 0, "Q");
    expect([fs.read("d/a"), c.read("d/a")]).toEqual(["abcd", "WXcd"]);
  });

  it("append with a length writes only to a file that has exactly this length (D64)", () => {
    const fs = new MemoryFileSystem();
    fs.create("a");
    fs.append("a", "xy", 0);
    expect(() => fs.append("a", "z", 1)).toThrow("a has 2 bytes instead of 1: somebody else has changed it. Nothing was written.");
    expect(fs.read("a")).toBe("xy");
  });

  it("copyEnd makes or replaces a file, which is not durable yet; no file has a second name", () => {
    const fs = new MemoryFileSystem();
    fs.create("d/a");
    fs.append("d/a", "12345");
    fs.create("d/b");
    fs.append("d/b", "old");
    fs.fsync("d/b");
    fs.fsyncDir("d");
    fs.copyEnd("d/a", 3, "d/b");
    expect([fs.read("d/b"), fs.hasOtherName("d/b")]).toEqual(["45", false]);
    fs.fsyncDir("d");
    fs.crash();
    expect(fs.read("d/b")).toBe("");
    expect(() => fs.copyEnd("x", 0, "y")).toThrow("copyEnd: no such file x");
  });

  it("failNextFsync fails exactly one fsync or fsyncDir", () => {
    const fs = new MemoryFileSystem();
    fs.create("a");
    fs.failNextFsync = true;
    expect(() => fs.fsyncDir("")).toThrow("injected fsync failure: fsyncDir ");
    expect(() => fs.fsync("a")).not.toThrow();
    expect(fs.failNextFsync).toBe(false);
  });
});
