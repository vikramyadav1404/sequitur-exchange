// COMPARE TWO ENGINES (D54): this one, and another one that prints the same lines for a log (src/replay/canonical.ts).

import type { EngineCommand, SeqNo } from "../domain/types.js";
import { encodeEvent } from "../log/eventLog.js";
import { canonicalReplay } from "../replay/canonical.js";
import { randomCommands, randomLog } from "./logText.js";
import { marketMix } from "./marketMix.js";
import { shrinkList } from "./shrink.js";

/** Replays a log text and returns what it printed, with the state hash after every `every`-th event. */
export type OtherEngine = (text: string, every: number) => string;

/** The first line that is not the same; `undefined` for a line that one of them did not print. */
export type Difference = { readonly line: number; readonly ours: string | undefined; readonly theirs: string | undefined };

export function firstDifference(ours: string, theirs: string): Difference | undefined {
  if (ours === theirs) return undefined;
  const [a, b] = [ours.split("\n"), theirs.split("\n")];
  let i = 0;
  while (a[i] === b[i]) i++;
  return { line: i + 1, ours: a[i], theirs: b[i] };
}

export const compareReplays = (text: string, other: OtherEngine, every = 1): Difference | undefined => firstDifference(canonicalReplay(text, every), other(text, every));

/** A log as our own writer makes it. */
export const plainLog = (commands: readonly EngineCommand[]): string =>
  commands.map((command, i) => encodeEvent({ seq: (i + 1) as SeqNo, ts: 1000 + i, command }) + "\n").join("");

export type SeedResult = Difference & {
  readonly text: string;
  /** A short list of commands that still gives a difference, or undefined if the difference is about how a record is written. */
  readonly commands: readonly EngineCommand[] | undefined;
};

/** Compare both engines on the random log of one seed. */
export function checkSeed(seed: number, events: number, other: OtherEngine): SeedResult | undefined {
  const commands = randomCommands(seed, events);
  return check(commands, randomLog(seed, commands), other);
}

/** The same for the other mix of commands (D71), in a log as our own writer makes it. */
export function checkMix(seed: number, events: number, other: OtherEngine): SeedResult | undefined {
  const commands = marketMix(seed, events);
  return check(commands, plainLog(commands), other);
}

function check(commands: readonly EngineCommand[], text: string, other: OtherEngine): SeedResult | undefined {
  const difference = compareReplays(text, other);
  if (difference === undefined) return undefined;
  const differs = (cs: readonly EngineCommand[]) => compareReplays(plainLog(cs), other) !== undefined;
  return { ...difference, text, commands: differs(commands) ? shrinkList(commands, differs) : undefined };
}
