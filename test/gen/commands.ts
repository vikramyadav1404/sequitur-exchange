// fast-check generators for command sequences.
//
// We generate abstract "ops" and turn them into commands with a small deterministic pass.
// This keeps ids meaningful (cancels point at earlier orders) and still lets fast-check
// shrink a failing sequence down to a minimal one.

import fc from "fast-check";
import type { Command, EngineCommand, RiskConfig, Side, StpMode } from "../../src/domain/types.js";
import { orderId, price, qty, STP_MODES } from "../../src/domain/types.js";
import { must, who } from "../support/builders.js";

// `w` picks the participant: P1..Pn, where n (2-4) is drawn once per sequence.
// `s` picks the self-match prevention mode: 0 = not set (default), 1..4 = STP_MODES[s - 1].
type Op =
  | { readonly k: "limit"; readonly w: number; readonly s: number; readonly side: Side; readonly px: number; readonly q: number }
  | { readonly k: "market"; readonly w: number; readonly s: number; readonly side: Side; readonly q: number }
  | { readonly k: "ioc"; readonly w: number; readonly s: number; readonly side: Side; readonly px: number; readonly q: number }
  | { readonly k: "fok"; readonly w: number; readonly s: number; readonly side: Side; readonly px: number; readonly q: number }
  | { readonly k: "postOnly"; readonly w: number; readonly side: Side; readonly px: number; readonly q: number }
  | { readonly k: "amend"; readonly pick: number; readonly px: number | null; readonly q: number | null } // amend an earlier id
  | { readonly k: "amendWhole"; readonly pick: number; readonly px: number | null; readonly q: number } // by the whole quantity (D87)
  | { readonly k: "amendUnknown"; readonly q: number }
  | { readonly k: "cancel"; readonly pick: number } // cancel one of the earlier ids
  | { readonly k: "cancelUnknown" } // cancel an id that was never used
  | { readonly k: "dupLimit"; readonly w: number; readonly pick: number; readonly side: Side; readonly px: number; readonly q: number };

const side = fc.constantFrom<Side>("Buy", "Sell");
const px = fc.integer({ min: 95, max: 105 }); // narrow range so orders actually cross
const q = fc.integer({ min: 1, max: 10 });
const pick = fc.nat({ max: 1000 });
const w = fc.nat({ max: 3 });
const st = fc.nat({ max: 4 });

export type GenOptions = {
  readonly marketAndIoc?: boolean;
  readonly fokAndPostOnly?: boolean;
  readonly amend?: boolean;
};

const opArb = (opts: GenOptions): fc.Arbitrary<Op> => {
  const weighted: fc.WeightedArbitrary<Op>[] = [
    { weight: 10, arbitrary: fc.record({ k: fc.constant("limit" as const), w, s: st, side, px, q }) },
    { weight: 4, arbitrary: fc.record({ k: fc.constant("cancel" as const), pick }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant("cancelUnknown" as const) }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant("dupLimit" as const), w, pick, side, px, q }) },
  ];
  if (opts.marketAndIoc !== false) {
    weighted.push(
      { weight: 2, arbitrary: fc.record({ k: fc.constant("market" as const), w, s: st, side, q }) },
      { weight: 2, arbitrary: fc.record({ k: fc.constant("ioc" as const), w, s: st, side, px, q }) },
    );
  }
  if (opts.fokAndPostOnly !== false) {
    weighted.push(
      { weight: 2, arbitrary: fc.record({ k: fc.constant("fok" as const), w, s: st, side, px, q: fc.integer({ min: 1, max: 20 }) }) },
      { weight: 2, arbitrary: fc.record({ k: fc.constant("postOnly" as const), w, side, px, q }) },
    );
  }
  if (opts.amend !== false) {
    const change = fc
      .record({ px: fc.option(px, { nil: null }), q: fc.option(q, { nil: null }) })
      .filter((c) => c.px !== null || c.q !== null);
    weighted.push(
      { weight: 3, arbitrary: fc.record({ k: fc.constant("amend" as const), pick }).chain((a) => change.map((c) => ({ ...a, ...c }))) },
      { weight: 1, arbitrary: fc.record({ k: fc.constant("amendUnknown" as const), q }) },
      // Up to twice the largest order: some name less than what is filled, and some much more than there was.
      { weight: 4, arbitrary: fc.record({ k: fc.constant("amendWhole" as const), pick, px: fc.option(px, { nil: null }), q: fc.integer({ min: 1, max: 20 }) }) },
    );
  }
  return fc.oneof(...weighted);
};

/** Turn abstract ops into concrete commands. New orders get ids 1, 2, 3, ... and participants P1..P`participants`. */
export function toCommands(ops: readonly Op[], participants = 2): Command[] {
  const issued: number[] = [];
  const p = (n: number) => who(`P${(n % participants) + 1}`);
  const mode = (n: number): { stp?: StpMode } => (n === 0 ? {} : { stp: STP_MODES[(n - 1) % STP_MODES.length] as StpMode });
  let nextId = 1;
  const UNKNOWN = 1_000_000; // never issued by this generator
  return ops.map((op): Command => {
    const id = (n: number) => must(orderId(n));
    switch (op.k) {
      case "limit":
        issued.push(nextId);
        return { type: "NewLimit", orderId: id(nextId++), participant: p(op.w), side: op.side, price: must(price(op.px)), qty: must(qty(op.q)), ...mode(op.s) };
      case "market":
        issued.push(nextId);
        return { type: "NewMarket", orderId: id(nextId++), participant: p(op.w), side: op.side, qty: must(qty(op.q)), ...mode(op.s) };
      case "ioc":
        issued.push(nextId);
        return { type: "NewIOC", orderId: id(nextId++), participant: p(op.w), side: op.side, price: must(price(op.px)), qty: must(qty(op.q)), ...mode(op.s) };
      case "fok":
        issued.push(nextId);
        return { type: "NewFOK", orderId: id(nextId++), participant: p(op.w), side: op.side, price: must(price(op.px)), qty: must(qty(op.q)), ...mode(op.s) };
      case "postOnly":
        issued.push(nextId);
        return { type: "NewLimit", orderId: id(nextId++), participant: p(op.w), side: op.side, price: must(price(op.px)), qty: must(qty(op.q)), postOnly: true };
      case "cancel": {
        const target = issued.length === 0 ? UNKNOWN : (issued[op.pick % issued.length] as number);
        return { type: "Cancel", orderId: id(target) };
      }
      case "cancelUnknown":
        return { type: "Cancel", orderId: id(UNKNOWN) };
      case "amend": {
        const target = issued.length === 0 ? UNKNOWN : (issued[op.pick % issued.length] as number);
        return {
          type: "Amend",
          orderId: id(target),
          ...(op.px === null ? {} : { newPrice: must(price(op.px)) }),
          ...(op.q === null ? {} : { newQty: must(qty(op.q)) }),
        };
      }
      case "amendWhole": {
        const target = issued.length === 0 ? UNKNOWN : (issued[op.pick % issued.length] as number);
        return { type: "Amend", orderId: id(target), ...(op.px === null ? {} : { newPrice: must(price(op.px)) }), newTotalQty: must(qty(op.q)) };
      }
      case "amendUnknown":
        return { type: "Amend", orderId: id(UNKNOWN), newQty: must(qty(op.q)) };
      case "dupLimit": {
        const reused = issued.length === 0 ? nextId : (issued[op.pick % issued.length] as number);
        if (issued.length === 0) issued.push(nextId++);
        return { type: "NewLimit", orderId: id(reused), participant: p(op.w), side: op.side, price: must(price(op.px)), qty: must(qty(op.q)) };
      }
    }
  });
}

/**
 * Up to `maxLength` commands. `size: "max"` matters: by default fast-check keeps arrays short whatever
 * maxLength says (about 10 elements), and short sequences never build a deep book.
 */
export const commandsArb = (opts: GenOptions = {}, maxLength = 60): fc.Arbitrary<Command[]> =>
  fc.tuple(fc.integer({ min: 2, max: 4 }), fc.array(opArb(opts), { maxLength, size: "max" })).map(([n, ops]) => toCommands(ops, n));

/** A random risk config (D33): each limit is set or not; sometimes an override for P1. */
export const riskConfigArb: fc.Arbitrary<RiskConfig> = fc
  .record({
    collarTicks: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
    maxOrderQty: fc.option(fc.integer({ min: 1, max: 10 }), { nil: undefined }),
    maxAbsPosition: fc.option(fc.integer({ min: 1, max: 20 }), { nil: undefined }),
    p1: fc.option(fc.record({ maxOrderQty: fc.integer({ min: 1, max: 6 }), maxAbsPosition: fc.integer({ min: 1, max: 8 }) }), { nil: undefined }),
  })
  .map((r) => ({
    ...(r.collarTicks === undefined ? {} : { collarTicks: r.collarTicks }),
    ...(r.maxOrderQty === undefined ? {} : { maxOrderQty: r.maxOrderQty }),
    ...(r.maxAbsPosition === undefined ? {} : { maxAbsPosition: r.maxAbsPosition }),
    ...(r.p1 === undefined ? {} : { overrides: [{ participant: who("P1"), ...r.p1 }] }),
  }));

/** Engine-level sequences: a ConfigSet first, then order commands. With `midConfig`, maybe one more ConfigSet in the middle. */
export const engineCommandsArb = (maxLength = 60, midConfig = false): fc.Arbitrary<EngineCommand[]> =>
  fc
    .tuple(riskConfigArb, commandsArb({}, maxLength), riskConfigArb, fc.nat())
    .map(([first, cmds, second, at]): EngineCommand[] => {
      const out: EngineCommand[] = [{ type: "ConfigSet", config: first }, ...cmds];
      if (midConfig && cmds.length > 0) out.splice(1 + (at % cmds.length), 0, { type: "ConfigSet", config: second });
      return out;
    });

/** Human-readable one-line form of a command, for failure messages. */
export function showCommand(c: EngineCommand): string {
  if (c.type === "ConfigSet") return `config(${JSON.stringify(c.config)})`;
  if (c.type === "PhaseChange") return `phase(${JSON.stringify(c)})`;
  if (c.type === "Halt" || c.type === "Resume" || c.type === "CancelAll" || c.type === "OperatorCancel" || c.type === "Disable" || c.type === "Enable") return JSON.stringify(c);
  const base = showBase(c);
  return c.type !== "Cancel" && c.type !== "Amend" && c.stp !== undefined ? `${base} stp=${c.stp}` : base;
}

function showBase(c: Command): string {
  switch (c.type) {
    case "NewLimit":
      return `${c.postOnly === true ? `postOnly${c.side}` : c.side === "Buy" ? "buy" : "sell"}(#${c.orderId}, ${c.price}, ${c.qty}, ${c.participant})`;
    case "NewFOK":
      return `fok${c.side}(#${c.orderId}, ${c.price}, ${c.qty}, ${c.participant})`;
    case "NewMarket":
      return `market${c.side}(#${c.orderId}, ${c.qty}, ${c.participant})`;
    case "NewIOC":
      return `ioc${c.side}(#${c.orderId}, ${c.price}, ${c.qty}, ${c.participant})`;
    case "Cancel":
      return `cancel(#${c.orderId})`;
    case "Amend":
      return `amend(#${c.orderId}, price=${c.newPrice ?? "-"}, ${c.newTotalQty === undefined ? `qty=${c.newQty ?? "-"}` : `whole=${c.newTotalQty}`})`;
  }
}

export const showCommands = (cmds: readonly EngineCommand[]): string =>
  cmds.map((c, i) => `  ${String(i + 1).padStart(3)}. ${showCommand(c)}`).join("\n");

/** Run settings from env: PROP_RUNS (how many runs), PROP_SEED + PROP_PATH (replay one failure). */
export function propParams<T = Command[]>(defaultRuns = 200): fc.Parameters<[T]> {
  const runs = Number(process.env["PROP_RUNS"] ?? defaultRuns);
  const seed = process.env["PROP_SEED"];
  const path = process.env["PROP_PATH"];
  if (seed === undefined) return { numRuns: runs };
  return path === undefined ? { numRuns: runs, seed: Number(seed) } : { numRuns: runs, seed: Number(seed), path };
}

/**
 * Like fc.assert, but on failure prints the SHRUNK command sequence in readable form,
 * plus the seed and path needed to replay exactly that failure.
 */
export function checkCommands<T extends EngineCommand = Command>(
  arb: fc.Arbitrary<T[]>,
  predicate: (cmds: T[]) => void,
  params: fc.Parameters<[T[]]> = propParams<T[]>(),
): void {
  const result = fc.check(fc.property(arb, predicate), params);
  if (!result.failed) return;
  const cmds = result.counterexample?.[0] ?? [];
  const cause = result.errorInstance instanceof Error ? result.errorInstance.message : String(result.errorInstance);
  throw new Error(
    [
      `Property failed after ${result.numRuns} run(s), shrunk ${result.numShrinks} time(s).`,
      `Reproduce with: PROP_SEED=${result.seed} PROP_PATH=${result.counterexamplePath ?? ""}`,
      `Minimal command sequence:`,
      showCommands(cmds),
      `Cause: ${cause}`,
    ].join("\n"),
  );
}
