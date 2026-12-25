// SNAPSHOTS OF LARGE STATES (D69), format v2. The usual format (src/storage/snapshot.ts) is one JSON object: it has to be in memory as
// a whole, more than once, and from some size on it can't be written at all. This one has the same content in lines, so it is
// written and read piece by piece. Every line is JSON:
//   {"v":2,"lastSeq":N,"hash":"<state hash>","log":"<checksum over the log's records 1 to lastSeq>","rules":70,"risk":...,"phase":...,"names":[...]}
//                                           `rules` is only there if somebody has asked for it (D73). Versions before that do not look at it
//                                           "filledCounts":true behind `phase`, if what the orders have filled is in the state hash (D87),
//                                           and then "halted":N, if the market is halted since event N (D88), and "disabled":[[participant,N],...],
//                                           if somebody is disabled (D92)
//   {"ids":[step,owner,step,owner,...]}     every id that was ever used, in ascending order: how far it is from the one before, and
//                                           whose it is, as a place in `names`
//   {"Buy":[[price,id,qty,owner,filled,postOnly],...]}   the resting orders, best price first and oldest order first; postOnly is 0 or 1
//   {"Sell":[...]}
//   {"end":"<SHA-256 of all lines before>"}
// `risk` and `phase` are as in the state hash. The last line also shows that the file is complete.

import { createHash } from "node:crypto";
import { canonicalPhase, phaseFromCanonical } from "../auction/phase.js";
import { OrderBook } from "../book/orderBook.js";
import { isHalted, NOT_HALTED, type EngineState } from "../engine/engine.js";
import { canonicalDisabled, stateHash } from "../replay/replay.js";
import { canonicalRisk, riskFromCanonical } from "../risk/riskGate.js";
import { err, ok, type OrderId, type ParticipantId, type Price, type Qty, type Result, type SeqNo, type Side } from "../domain/types.js";
import type { OpenFile } from "./fs.js";
import { eachLine, PIECE, textOf } from "./logFile.js";

const HEAD = '{"v":2,';
/** So many ids or orders are in one line. */
const PER_LINE = 1000;
const SIDES = ["Buy", "Sell"] as const;

/** Give the file to `take`, piece by piece. */
export function largeSnapshot(state: EngineState, logSum: string | undefined, take: (piece: string) => void, rules?: number): void {
  const hash = createHash("sha256");
  let piece = "";
  const give = (): void => {
    hash.update(piece);
    take(piece);
    piece = "";
  };
  const line = (value: object): void => {
    piece += `${JSON.stringify(value)}\n`;
    if (piece.length >= PIECE) give();
  };
  /** Collects items, and writes a line whenever there are enough of them. */
  const list = <T>(name: string, most: number) => {
    let items: T[] = [];
    const end = (): void => {
      if (items.length > 0) line({ [name]: items });
      items = [];
    };
    const add = (item: T): void => {
      if (items.push(item) === most) end();
    };
    return { add, end };
  };

  const { book, lastSeq, risk, phase, filledCounts } = state;
  const names = [...book.participants()];
  const owner = new Map(names.map((name, i) => [name, i]));
  line({ v: 2, lastSeq, hash: stateHash(state), ...(logSum === undefined ? {} : { log: logSum }), ...(rules === undefined ? {} : { rules }), risk: canonicalRisk(risk), phase: canonicalPhase(phase), ...(filledCounts === true ? { filledCounts } : {}), ...(isHalted(state) ? { halted: state.haltedAt } : {}), ...(state.disabled.size > 0 ? { disabled: canonicalDisabled(state.disabled) } : {}), names });
  const ids = list<number>("ids", 2 * PER_LINE);
  let before = 0;
  book.eachId((id, who) => {
    ids.add(id - before);
    ids.add(owner.get(who) as number);
    before = id;
  });
  ids.end();
  for (const side of SIDES) {
    const orders = list<number[]>(side, PER_LINE);
    book.eachOrder(side, (price, o, filled) => orders.add([price, o.orderId, o.qty, owner.get(o.participant) as number, filled, o.postOnly === true ? 1 : 0]));
    orders.end();
  }
  give();
  take(`${JSON.stringify({ end: hash.digest("hex") })}\n`);
}

export const isLargeSnapshot = (file: OpenFile): boolean => textOf(file.read(0, HEAD.length)) === HEAD;

/** What a snapshot file has: the state, and the checksum of the log that it belongs to. Older versions did not write that. */
export type SavedState = { readonly state: EngineState; readonly log: string | undefined; readonly rules: number | undefined };

type Head = { lastSeq: SeqNo; hash: string; log?: string; rules?: number; risk: unknown; phase: unknown; filledCounts?: true; halted?: SeqNo; disabled?: [ParticipantId, SeqNo][]; names: ParticipantId[] };
type Part = { ids?: number[]; end?: string } & { [side in Side]?: [Price, OrderId, Qty, number, number, 0 | 1][] };

/** Read and check such a file. It is only used if every line is as it was written. */
export function readLargeSnapshot(file: OpenFile): Result<SavedState> {
  const hash = createHash("sha256");
  const book = new OrderBook();
  let head: Head | undefined;
  let end: string | undefined;
  let id = 0;
  let more = false; // something behind the last line
  const rest = eachLine(file, 0, (line) => {
    more = end !== undefined;
    if (line === undefined || more) return false;
    if (head === undefined) {
      head = JSON.parse(line) as Head;
    } else {
      const { names } = head;
      const part = JSON.parse(line) as Part;
      end = part.end;
      for (let i = 0; i + 1 < (part.ids?.length ?? 0); i += 2) {
        id += part.ids?.[i] as number;
        book.reserveId(id as OrderId, names[part.ids?.[i + 1] as number] as ParticipantId);
      }
      for (const side of SIDES) {
        for (const [price, orderId, qty, owner, filled, postOnly] of part[side] ?? []) {
          book.restoreOrder(side, price, { orderId, qty, participant: names[owner] as ParticipantId, postOnly: postOnly === 1 }, filled);
        }
      }
    }
    if (end === undefined) hash.update(`${line}\n`);
    return true;
  });
  if (head === undefined || rest || more || end === undefined) return err("it is not complete, or not only one snapshot");
  if (hash.digest("hex") !== end) return err("the checksum at its end does not match");
  const state: EngineState = { book, lastSeq: head.lastSeq, risk: riskFromCanonical(head.risk), phase: phaseFromCanonical(head.phase), filledCounts: head.filledCounts === true, haltedAt: head.halted ?? NOT_HALTED, disabled: new Map(head.disabled) };
  if (stateHash(state) !== head.hash) return err("restored state hashes differently");
  return ok({ state, log: head.log, rules: head.rules });
}
