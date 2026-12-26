// Tiny argument parser for the CLIs: positional args + `--flag value` pairs + `--switch` (no value).

import { basename } from "node:path";
import type { Durability } from "../log/eventLog.js";
import { ChangedLogError } from "../storage/chain.js";
import { nodeFs } from "../storage/nodeFs.js";
import { DamagedLogError, LOG_NAME, OtherRulesError, UnknownRecordError } from "../storage/recovery.js";

export type Args = { readonly positional: string[]; readonly flags: Map<string, string>; readonly switches: Set<string> };

export function parseArgs(argv: readonly string[], knownFlags: readonly string[], knownSwitches: readonly string[] = []): Args {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith("--")) {
      const name = a.slice(2);
      if (knownSwitches.includes(name)) {
        switches.add(name);
        continue;
      }
      if (!knownFlags.includes(name)) fail(`unknown flag --${name}`);
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) fail(`--${name} needs a value`);
      flags.set(name, v);
      i++;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags, switches };
}

export function intFlag(args: Args, name: string): number | undefined {
  const v = args.flags.get(name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) fail(`--${name} must be a positive integer, got ${v}`);
  return n;
}

/** --durability none | per-event | batch:N (D39); undefined if it is not given. */
export function durabilityFlag(args: Args): Durability | undefined {
  const v = args.flags.get("durability");
  if (v === undefined) return undefined;
  if (v === "per-event" || v === "group" || v === "none") return { kind: v };
  const m = /^batch:(\d+)$/.exec(v);
  if (m !== null && Number(m[1]) > 0) return { kind: "batch", every: Number(m[1]) };
  return fail(`--durability must be none, per-event, group or batch:N, got ${v}`);
}

/** A file that a program is told to write from its beginning. The log of a market would be empty then, so it is refused. */
export function outputFile(path: string): string {
  if (basename(path) === LOG_NAME && nodeFs.read(path) !== undefined) fail(`${path} is the log of a market, and this would empty it. Choose another name.`);
  return path;
}

/** Open or recover a log directory. If it is damaged, or a newer version has written it, say so and stop (D59, D63). */
export function openLog<T>(open: () => T): T {
  try {
    return open();
  } catch (e) {
    if (e instanceof UnknownRecordError || e instanceof DamagedLogError || e instanceof ChangedLogError || e instanceof OtherRulesError) fail(e.message);
    throw e;
  }
}

export function fail(msg: string): never {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(2);
}
