// Tiny argument parser for the CLIs: positional args + `--flag value` pairs + `--switch` (no value).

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

export function fail(msg: string): never {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(2);
}
