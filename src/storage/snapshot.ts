// SNAPSHOTS (D40): the engine state written to a file, so recovery does not replay the whole log.
//
// File `snap-<lastSeq, 12 digits>.json`, one JSON object (a large state is written in another way: src/storage/largeSnapshot.ts, D69):
//   {"v":1,"lastSeq":N,"hash":"<sha256 of state>","state":"<canonical state JSON text>",
//    "owners":[[id,participant],...],"filled":[[id,lots],...],"detailsHash":"<sha256 of [owners,filled]>",
//    "log":"<checksum over the log's records 1 to lastSeq>"}
// `state` is exactly canonicalState() (the text the state hash is computed from), so a snapshot whose
// hash does not match its state is detected and ignored. `owners` is not in the state hash, and `filled` only from some event on (D87),
// but they matter: the risk gate books a maker's fill on the owner of its id. So they have a hash
// of their own (D50). `log` says which log the snapshot belongs to: if somebody puts another log next to it, for
// example one from a backup, it must not be used (D63). Older snapshots do not have these two fields. They are still read, but
// without `log` recovery first makes sure that the log gives the same state.
// Written as: temp file -> fsync -> rename -> fsync the directory, so a crash leaves either the old
// set of snapshots or the new complete one, never a half-written snapshot under the real name.

import { phaseFromCanonical } from "../auction/phase.js";
import { OrderBook } from "../book/orderBook.js";
import { NOT_HALTED, type EngineState } from "../engine/engine.js";
import { canonicalState, stateHash } from "../replay/replay.js";
import { riskFromCanonical } from "../risk/riskGate.js";
import {
  err,
  ok,
  type OrderId,
  type ParticipantId,
  type Price,
  type Result,
  type SeqNo,
  type Side,
} from "../domain/types.js";
import { joinPath, writeWhole, type FileSystem } from "./fs.js";
import { isLargeSnapshot, largeSnapshot, readLargeSnapshot, type SavedState } from "./largeSnapshot.js";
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

/** Is it the same state in every respect, also in what the state hash leaves out? Needs little memory, however large they are. */
export function sameState(a: EngineState, b: EngineState): boolean {
  const all = ({ book }: EngineState): string => {
    const hash = createHash("sha256");
    let text = "";
    const add = (more: string): void => {
      text += more;
      if (text.length < 1 << 16) return;
      hash.update(text);
      text = "";
    };
    book.eachId((id, who) => add(`${id} ${who}\n`));
    for (const side of ["Buy", "Sell"] as const) book.eachOrder(side, (_price, o, filled) => add(`${o.orderId} ${filled}\n`));
    return hash.update(text).digest("hex");
  };
  return stateHash(a) === stateHash(b) && all(a) === all(b);
}

/** From so many ids and resting orders on a snapshot is written in lines (D69). */
export const LARGE = 1 << 16;

/**
 * The rules that this version answers by, as the number of the decision that has changed them last. A snapshot with it was made by a
 * version with the same answers (D73).
 */
export const RULES = 74;

/**
 * Write a snapshot of `state` into `dir` safely (temp, fsync, rename, fsync dir). Errors are thrown (fatal). With `rules` it is
 * written in lines, however small it is: only that format has a place for them.
 */
export function writeSnapshot(fs: FileSystem, dir: string, state: EngineState, logSum?: string, large = LARGE, rules?: number): string {
  const name = snapshotName(state.lastSeq);
  writeWhole(fs, dir, name, (tmp) => {
    fs.create(tmp);
    if (rules === undefined && state.book.idCount() + state.book.restingCount() < large) fs.append(tmp, encodeSnapshot(state, logSum));
    else largeSnapshot(state, logSum, (piece) => fs.append(tmp, piece), rules);
  });
  return name;
}

// A MARK (D69) says that the log had at least so many events, and nothing else: an empty file whose name has the number of the last
// one. Between two snapshots it shows if the end of the log is gone, as a snapshot would.
const MARK = /^log\.mark-(\d{12})$/;
export const markName = (lastSeq: number): string => `log.mark-${String(lastSeq).padStart(12, "0")}`;

/** The marks in `dir`. There is only one, unless somebody has put a file there. */
export const listMarks = (fs: FileSystem, dir: string): string[] => fs.list(dir).filter((n) => MARK.test(n));

/** The number of events that a snapshot or a mark tells of, from its name. */
export const eventsOf = (name: string): number => Number((MARK.exec(name) ?? NAME.exec(name))?.[1]);

/** Move the mark `old` to `lastSeq`, or make one if there is none. The log has to be durable up to there. */
export function writeMark(fs: FileSystem, dir: string, lastSeq: number, old: string | undefined): string {
  const name = markName(lastSeq);
  if (old === undefined) fs.create(joinPath(dir, name));
  else fs.rename(joinPath(dir, old), joinPath(dir, name));
  fs.fsyncDir(dir);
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
  risk: unknown;
  phase: unknown;
  filled?: unknown; // only if `filledCounts`
  halted?: SeqNo; // only in a halt
  disabled?: [ParticipantId, SeqNo][]; // only if somebody is
};

/** Read and check a snapshot file. Any problem is an error, never a throw. */
export function readSnapshot(fs: FileSystem, path: string): Result<SavedState> {
  try {
    const large = fs.reading(path, (file) => (isLargeSnapshot(file) ? readLargeSnapshot(file) : undefined));
    if (large !== undefined) return large;
    const text = fs.read(path) ?? "";
    const state = decodeSnapshot(text);
    return state.ok ? ok({ state: state.value, log: /,"log":"([0-9a-f]{8})"\}$/.exec(text)?.[1], rules: undefined }) : state;
  } catch (e) {
    return err(`unreadable snapshot: ${e instanceof Error ? e.message : String(e)}`);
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
    const risk = riskFromCanonical(c.risk);
    const state: EngineState = { book, lastSeq: c.lastSeq as SeqNo, risk, phase: phaseFromCanonical(c.phase), filledCounts: c.filled !== undefined, haltedAt: c.halted ?? NOT_HALTED, disabled: new Map(c.disabled) };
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
