// Runs the same commands through the engine and through the plain market, and finds the first place where they differ (D71).

import { initialState, stepInPlace } from "../../src/engine/engine.js";
import { canonicalState } from "../../src/replay/replay.js";
import { shrinkList } from "../../src/sim/shrink.js";
import type { EngineCommand, SeqNo } from "../../src/domain/types.js";
import { exact, PlainMarket, type Json } from "./plainMarket.js";

/**
 * One text for one value: numbers are written out, and the order of the fields does not matter. Only the volume that an auction
 * reports is compared as a JavaScript number has it: it is the one total that the engine may round (D54).
 */
export function show(x: Json): string {
  if (typeof x === "bigint") return String(x);
  if (Array.isArray(x)) return `[${x.map(show).join(",")}]`;
  if (typeof x === "object" && x !== null) return `{${Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}:${k === "volume" ? String(Number(v)) : show(v)}`).join(",")}}`;
  return JSON.stringify(x);
}

/** The state of the engine from the text that is hashed. Its numbers are read as they are written, whatever their size. */
const stateOf = (text: string): Json => exactJson(text);
export function exactJson(text: string): Json {
  // A number outside a text becomes a text with a mark, and then a bigint. No name in a market has a "#".
  const marked = text.replace(/("(?:[^"\\]|\\.)*")|(-?\d+)/g, (_all, quoted: string | undefined, digits: string) => quoted ?? `"#${digits}"`);
  return JSON.parse(marked, (_key, value: unknown) => (typeof value === "string" && value.startsWith("#") ? BigInt(value.slice(1)) : value)) as Json;
}

export type Difference = { readonly event: number; readonly what: string; readonly engine: string; readonly model: string };

/** `states`: compare the whole state after every so many events, and at the end. */
export function firstDifference(commands: readonly EngineCommand[], states = 20): Difference | undefined {
  let state = initialState();
  const model = new PlainMarket();
  for (const [i, command] of commands.entries()) {
    const event = i + 1;
    const r = stepInPlace(state, { seq: event as SeqNo, ts: 0, command });
    state = r.state;
    const [engine, wanted] = [show(exact(r.outputs)), show(model.step(command as unknown as Json))];
    if (engine !== wanted) return { event, what: "outputs", engine, model: wanted };
    if (event % states !== 0 && event !== commands.length) continue;
    const [a, b] = [show(stateOf(canonicalState(state))), show(model.state())];
    if (a !== b) return { event, what: "state", engine: a, model: b };
  }
  return undefined;
}

/** Throws with a short list of commands if they differ. `again` says how to get the same commands. */
export function mustAgree(commands: readonly EngineCommand[], again: string, compare: (c: readonly EngineCommand[]) => Difference | undefined = firstDifference): void {
  const d = compare(commands);
  if (d === undefined) return;
  const short = shrinkList(commands, (c) => compare(c) !== undefined);
  const s = compare(short) as Difference;
  throw new Error(
    [`${again}: the ${s.what} of event ${s.event} differ`, `  engine ${s.engine}`, `  model  ${s.model}`, `shortest list of commands found (${short.length} of ${commands.length}):`, ...short.map((c) => `  ${JSON.stringify(c)}`)].join("\n"),
  );
}
