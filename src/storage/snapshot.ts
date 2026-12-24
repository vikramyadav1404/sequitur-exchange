// SNAPSHOTS (D40): the engine state written to a file, so recovery does not replay the whole log.
//
// File `snap-<lastSeq, 12 digits>.json`, one JSON object:
//   {"v":1,"lastSeq":N,"hash":"<sha256 of state>","state":"<canonical state JSON text>",
//    "owners":[[id,participant],...],"filled":[[id,lots],...],"detailsHash":"<sha256 of [owners,filled]>",
//    "log":"<checksum over the log's records 1 to lastSeq>"}
// `state` is exactly canonicalState() (the text the state hash is computed from), so a snapshot whose
// hash does not match its state is detected and ignored. `owners` and `filled` are not in the state
// hash, but they matter: the risk gate books a maker's fill on the owner of its id. So they have a hash
// of their own (D50). `log` says which log the snapshot belongs to: if somebody puts another log next to it, for
// example one from a backup, it must not be used (D63). Older snapshots do not have these two fields. They are still read, but
// without `log` recovery first makes sure that the log gives the same state.
// Written as: temp file -> fsync -> rename -> fsync the directory, so a crash leaves either the old
// set of snapshots or the new complete one, never a half-written snapshot under the real name.

import { phaseFromCanonical } from "../auction/phase.js";
import { OrderBook } from "../book/orderBook.js";
import type { EngineState } from "../engine/engine.js";
import { canonicalState, stateHash } from "../replay/replay.js";
import type { RiskState } from "../risk/riskGate.js";
import {
  err,
  ok,
  type OrderId,
  type ParticipantId,
  type Price,
  type Result,
  type RiskConfig,
  type SeqNo,
  type Side,
} from "../domain/types.js";
import { writeWhole, type FileSystem } from "./fs.js";
import { createHash } from "node:crypto";

const NAME = /^snap-(\d{12})\.json$/;
export const snapshotName = (lastSeq: number): string => `snap-${String(lastSeq).padStart(12, "0")}.json`;
/** The lastSeq in a snapshot file name (as listed by `listSnapshots`). */
export const snapshotSeq = (name: string): number => Number(name.slice("snap-".length, -".json".length));

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const detailsHash = (book: OrderBook): string => sha256(JSON.stringify([book.ownerList(), book.filledList()]));

const FIELDS: readonly string[] = ["v", "lastSeq", "hash", "state", "owners", "filled", "detailsHash", "log"];

/** `logSum`: the checksum over the records of the log up to this state (`LogEnd`). */
export function encodeSnapshot(state: EngineState, logSum?: string): string {
  return JSON.stringify({
    v: 1,
    lastSeq: state.lastSeq,
    hash: stateHash(state),
    state: canonicalState(state),
    owners: state.book.ownerList(),
    filled: state.book.filledList(),
    detailsHash: detailsHash(state.book),
    ...(logSum === undefined ? {} : { log: logSum }),
  });
}

/** Write a snapshot of `state` into `dir` safely (temp, fsync, rename, fsync dir). Errors are thrown (fatal). */
export function writeSnapshot(fs: FileSystem, dir: string, state: EngineState, logSum?: string): string {
  const name = snapshotName(state.lastSeq);
  writeWhole(fs, dir, name, (tmp) => {
    fs.create(tmp);
    fs.append(tmp, encodeSnapshot(state, logSum));
  });
  return name;
}

/** Snapshot file names in `dir`, newest (highest lastSeq) first. Temp files are ignored. */
export function listSnapshots(fs: FileSystem, dir: string): string[] {
  return fs
    .list(dir)
    .filter((n) => NAME.test(n))
    .sort()
    .reverse();
}

type Canonical = {
  lastSeq: number;
  bids: [number, (string | number)[][]][];
  asks: [number, (string | number)[][]][];
  usedIds: number[];
  risk: { config: [number | null, number | null, number | null, [string, number | null, number | null][]]; positions: [string, number][]; lastTradePrice: number | null };
  phase: unknown;
};

/** What a snapshot file has: the state, and the checksum of the log that it belongs to. Older versions did not write that. */
export type SavedState = { readonly state: EngineState; readonly log: string | undefined };

/** Read and check a snapshot file. Any problem is an error, never a throw. */
export function readSnapshot(fs: FileSystem, path: string): Result<SavedState> {
  try {
    const text = fs.read(path) ?? "";
    const state = decodeSnapshot(text);
    return state.ok ? ok({ state: state.value, log: /,"log":"([0-9a-f]{8})"\}$/.exec(text)?.[1] }) : state;
  } catch (e) {
    return err(`unreadable snapshot: ${e instanceof Error ? e.message : String(e)}`); // for example, it is too long for one text
  }
}

/**
 * Parse and check a snapshot file. Any problem (bad JSON, wrong hash, wrong shape) is an error, never a throw. `sumAt` gives the
 * checksum over the first records of the log next to it, if the caller has one: then the snapshot has to belong to that log.
 */
export function decodeSnapshot(text: string, sumAt: (lastSeq: number) => string | undefined = () => undefined): Result<EngineState> {
  try {
    const f = JSON.parse(text) as { v?: unknown; lastSeq?: unknown; hash?: unknown; state?: unknown; owners?: unknown; filled?: unknown; detailsHash?: unknown; log?: unknown };
    if (f.v !== 1 || typeof f.state !== "string" || typeof f.hash !== "string" || typeof f.lastSeq !== "number") return err("not a v1 snapshot");
    const extra = Object.keys(f).filter((k) => !FIELDS.includes(k)); // e.g. a damaged "detailsHash" key
    if (extra.length > 0) return err(`unexpected field(s): ${extra.join(", ")}`);
    if (sha256(f.state) !== f.hash) return err("hash does not match the state");
    const c = JSON.parse(f.state) as Canonical;
    if (c.lastSeq !== f.lastSeq) return err("lastSeq does not match the state");
    const owners = (f.owners as [number, string][]).map(([id, p]) => [id as OrderId, p as ParticipantId] as const);
    const filled = new Map((f.filled as [number, number][]).map(([id, n]) => [id as OrderId, n]));
    const levels = (side: Side, ls: Canonical["bids"]) =>
      ls.map(([price, orders]) => ({
        side,
        price: price as Price,
        orders: orders.map((o) => ({ orderId: o[0] as OrderId, qty: o[1] as number, participant: o[2] as ParticipantId, postOnly: o[3] === "postOnly" })),
      }));
    const book = OrderBook.restore({ levels: [...levels("Buy", c.bids), ...levels("Sell", c.asks)], owners, filled });
    const [collarTicks, maxOrderQty, maxAbsPosition, overrides] = c.risk.config;
    const config: RiskConfig = {
      ...(collarTicks === null ? {} : { collarTicks }),
      ...(maxOrderQty === null ? {} : { maxOrderQty }),
      ...(maxAbsPosition === null ? {} : { maxAbsPosition }),
      ...(overrides.length === 0
        ? {}
        : {
            overrides: overrides.map(([participant, q, a]) => ({
              participant: participant as ParticipantId,
              ...(q === null ? {} : { maxOrderQty: q }),
              ...(a === null ? {} : { maxAbsPosition: a }),
            })),
          }),
    };
    const risk: RiskState = {
      config,
      positions: new Map(c.risk.positions.map(([p, n]) => [p as ParticipantId, n])),
      lastTradePrice: c.risk.lastTradePrice === null ? undefined : (c.risk.lastTradePrice as Price),
    };
    const state: EngineState = { book, lastSeq: c.lastSeq as SeqNo, risk, phase: phaseFromCanonical(c.phase) };
    // The rebuilt state must hash to the same values, or the snapshot is not trusted.
    if (stateHash(state) !== f.hash) return err("restored state hashes differently");
    if (f.detailsHash !== undefined && detailsHash(book) !== f.detailsHash) return err("detailsHash does not match owners and filled");
    const sum = sumAt(f.lastSeq);
    if (f.log !== undefined && sum !== undefined && f.log !== sum) return err("it was made from another log than the one next to it");
    return ok(state);
  } catch (e) {
    return err(`unreadable snapshot: ${e instanceof Error ? e.message : String(e)}`);
  }
}
