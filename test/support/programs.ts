// The programs of this project as processes of their own: start them, and stop them the way an operator does or the way a crash does.

import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { once } from "node:events";

/**
 * Windows has no signals. There `kill("SIGTERM")` ends a process at once, just like "SIGKILL": nothing of what the program does at its end is done, and its exit
 * code is null. An operator presses Ctrl+C there, and Node tells the program so as SIGINT. But no process can press it for another one. So on Windows this
 * is loaded before the program, and a message from here does what Node does after Ctrl+C: the program's own code for its end runs, in the real process.
 * Not tried by this: that Windows itself brings Ctrl+C to the program.
 */
const WINDOWS = process.platform === "win32";
const LISTENS = `data:text/javascript,${encodeURIComponent('process.on("message", () => process.emit("SIGINT")); process.channel.unref();')}`;

/** Start one of the programs with this Node. Nothing goes into it, and what it prints can be read. */
export function start(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Started {
  const stdio: StdioOptions = ["ignore", "pipe", "pipe", ...(WINDOWS ? (["ipc"] as const) : [])];
  return spawn(process.execPath, [...(WINDOWS ? ["--import", LISTENS] : []), ...args], { stdio, env }) as Started;
}
export type Started = ChildProcess & { readonly stdout: NonNullable<ChildProcess["stdout"]>; readonly stderr: NonNullable<ChildProcess["stderr"]> };

/** "ask": like Ctrl+C, and then it has to end by itself and without an error. "kill": like a crash. When this is over, everything that it has printed was read. */
export async function stop(p: ChildProcess, how: "ask" | "kill"): Promise<void> {
  if (p.exitCode !== null || p.signalCode !== null) return;
  const end = once(p, "close");
  if (how === "kill") p.kill("SIGKILL");
  else if (WINDOWS) p.send("stop");
  else p.kill("SIGTERM");
  await end;
  if (how === "ask" && p.exitCode !== 0) throw new Error(`the program was asked to stop, and ended with exit code ${p.exitCode}, signal ${p.signalCode}`);
}
