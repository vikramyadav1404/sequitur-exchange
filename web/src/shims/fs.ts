// The browser has no file system. The engine reaches node:fs only through src/storage/nodeFs.ts
// (D37), which the web app never calls: it uses MemoryFileSystem instead. If a node:fs function is
// called by mistake, fail loudly instead of doing something silent.

const noFs = (name: string) => (): never => {
  throw new Error(`${name} is not available in the browser`);
};

export const appendFileSync: (...args: unknown[]) => void = noFs("appendFileSync");
export const readFileSync: (...args: unknown[]) => string = noFs("readFileSync");
export const readSync: (...args: unknown[]) => number = noFs("readSync");
export const writeFileSync: (...args: unknown[]) => void = noFs("writeFileSync");
export const closeSync: (...args: unknown[]) => void = noFs("closeSync");
export const existsSync: (...args: unknown[]) => boolean = noFs("existsSync");
export const fsyncSync: (...args: unknown[]) => void = noFs("fsyncSync");
export const mkdirSync: (...args: unknown[]) => void = noFs("mkdirSync");
export const openSync: (...args: unknown[]) => number = noFs("openSync");
export const readdirSync: (...args: unknown[]) => string[] = noFs("readdirSync");
export const renameSync: (...args: unknown[]) => void = noFs("renameSync");
export const rmSync: (...args: unknown[]) => void = noFs("rmSync");
export const truncateSync: (...args: unknown[]) => void = noFs("truncateSync");
export const fstatSync: (...args: unknown[]) => { size: number } = noFs("fstatSync");
export const lstatSync: (...args: unknown[]) => { isSymbolicLink(): boolean; nlink: number } | undefined = noFs("lstatSync");
export const statSync: (...args: unknown[]) => { mode: number } | undefined = noFs("statSync");
export const chmodSync: (...args: unknown[]) => void = noFs("chmodSync");
export const constants = { O_WRONLY: 0, O_APPEND: 0, O_CREAT: 0, O_TRUNC: 0, O_NOFOLLOW: 0 };
