// The browser has no file system. The engine only touches node:fs inside the log
// file helpers (FileLogWriter, readLog, createEmptyLog), which the web app never calls.
// If one is called by mistake, fail loudly instead of doing something silent.

const noFs = (name: string) => (): never => {
  throw new Error(`${name} is not available in the browser`);
};

export const appendFileSync: (...args: unknown[]) => void = noFs("appendFileSync");
export const readFileSync: (...args: unknown[]) => string = noFs("readFileSync");
export const writeFileSync: (...args: unknown[]) => void = noFs("writeFileSync");
