// The ids that were used, and by whom (D68): the same answers as a Map, whatever the ids are.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { OrderBook } from "../../src/book/orderBook.js";
import { BLOCK, Owners } from "../../src/book/owners.js";
import { canonicalPhase } from "../../src/auction/phase.js";
import { initialState } from "../../src/engine/engine.js";
import { canonicalState, replayEvents, stateHash } from "../../src/replay/replay.js";
import { canonicalRisk } from "../../src/risk/riskGate.js";
import { randomCommands } from "../../src/sim/logText.js";
import type { OrderId, ParticipantId, SeqNo } from "../../src/domain/types.js";
import { iocBuy } from "../support/builders.js";
import { createHash } from "node:crypto";

const MAX = Number.MAX_SAFE_INTEGER;
const who = (k: number) => `P${k}` as ParticipantId;
const listOf = (o: Owners): [number, string][] => {
  const list: [number, string][] = [];
  o.each((id, name) => list.push([id, name]));
  return list;
};

/** Ids next to each other, around the ends of blocks, far away from each other and very large. */
const idArb = fc.oneof(
  fc.integer({ min: 1, max: 200 }),
  fc.integer({ min: BLOCK - 40, max: BLOCK + 40 }),
  fc.integer({ min: 1, max: 5 }).map((k) => k * BLOCK),
  fc.integer({ min: MAX - 60, max: MAX }),
  fc.integer({ min: 1, max: MAX }),
);

describe("Owners", () => {
  it("answers like a Map, and lists the ids in ascending order (property)", () => {
    fc.assert(
      fc.property(fc.uniqueArray(idArb, { maxLength: 300, size: "max" }), fc.integer({ min: 1, max: 9 }), (ids, traders) => {
        const map = new Map<number, string>();
        const owners = new Owners();
        for (const id of ids) {
          expect([owners.has(id as OrderId), owners.get(id as OrderId)]).toEqual([false, undefined]);
          map.set(id, who(id % traders));
          owners.add(id as OrderId, who(id % traders));
        }
        const sorted = [...map].sort(([a], [b]) => a - b);
        const copy = owners.clone();
        for (const id of [1, BLOCK, MAX - 7, 12_345]) if (!map.has(id)) owners.add(id as OrderId, who(77)); // the copy must not see these
        expect([copy.size, listOf(copy), [...copy.everybody()].sort()]).toEqual([map.size, sorted, [...new Set(map.values())].sort()]);
        for (const [id, name] of map) expect(owners.get(id as OrderId)).toBe(name);
      }),
      { numRuns: 200 },
    );
  });

  it("changes a block from a list into an array without losing an id", () => {
    const owners = new Owners();
    const ids = Array.from({ length: BLOCK }, (_, i) => BLOCK + ((i * 7) % BLOCK)); // every place of one block, in a mixed order
    ids.forEach((id, i) => {
      owners.add(id as OrderId, who(i % 3));
      if (i < 40 || i === BLOCK - 1) expect(listOf(owners)).toEqual(ids.slice(0, i + 1).map((d, k) => [d, `P${k % 3}`]).sort(([a], [b]) => (a as number) - (b as number)));
    });
    expect(owners.size).toBe(BLOCK);
    const inside = owners as unknown as { names: string[]; blocks: Map<number, unknown> };
    expect(inside.names).toEqual(["P0", "P1", "P2"]); // every name is there once
    expect([...inside.blocks.values()]).toEqual([expect.any(Uint32Array)]);
    const few = new Owners();
    for (let k = 0; k < 5; k++) few.add((k * BLOCK + 1) as OrderId, who(k));
    expect([...(few as unknown as typeof inside).blocks.values()].every((b) => Array.isArray(b) && b.length === 2)).toBe(true); // no array for one id
  });

  it("knows nothing about what is no id", () => {
    const owners = new Owners();
    for (let id = 1; id <= 100; id++) owners.add(id as OrderId, who(1));
    for (const odd of ["7", 1.5, NaN, -7, 0, Infinity, null, undefined, [7], 2 ** 53]) expect(owners.get(odd as OrderId), String(odd)).toBeUndefined();
  });

  it("names the id if a range has one that is used, and has no range if there is no id", () => {
    const owners = new Owners();
    owners.eachRange(() => expect.unreachable());
    expect(owners.largest()).toBe(0);
    const used = 3 * BLOCK + 700;
    owners.add(used as OrderId, who(1));
    for (const [from, count] of [[3 * BLOCK + 600, 200], [used - 3, 5], [2 * BLOCK + 900, BLOCK + 500]] as const) {
      const copy = owners.clone();
      expect(() => copy.addRange(from as OrderId, count, who(2)), `${count} from ${from} on`).toThrow(`order id ${used} is used twice`);
    }
    owners.addRange((used + 1) as OrderId, 2 * BLOCK, who(2));
    const ranges: [number, number][] = [];
    owners.eachRange((from, count) => ranges.push([from, count]));
    expect([ranges, owners.largest(), owners.size]).toEqual([[[used, 2 * BLOCK + 1]], used + 2 * BLOCK, 2 * BLOCK + 1]);
  });

  it("does not let an id be used twice", () => {
    const owners = new Owners();
    owners.add(5 as OrderId, who(1));
    expect(() => owners.add(5 as OrderId, who(2))).toThrow("order id 5 is used twice");
    expect(owners.get(5 as OrderId)).toBe("P1");
  });

  it("an id that was used a million orders ago is still a duplicate", () => {
    const book = new OrderBook();
    for (let id = 1; id <= 1_000_000; id++) book.apply(iocCheap(id));
    for (const id of [1, 1_024, 500_000, 1_000_000]) expect(book.apply(iocCheap(id))).toEqual([{ type: "Rejected", orderId: id, reason: "duplicate orderId" }]);
    expect([book.idCount(), book.ownerOf(777_777 as OrderId), book.ownerOf(1_000_001 as OrderId)]).toEqual([1_000_000, "P1", undefined]);
  });
});

const template = iocBuy(1, 5, 1);
const iocCheap = (id: number) => ({ ...template, orderId: id as OrderId }) as typeof template;

describe("the state hash", () => {
  it("is the SHA-256 of the same text as before, however long it is", () => {
    const states = [initialState(), ...Array.from({ length: 60 }, (_, seed) => replayEvents(randomCommands(seed + 1, 150).map((command, i) => ({ seq: (i + 1) as SeqNo, ts: 0, command }))).state)];
    const many = initialState();
    for (let id = 1; id <= 40_000; id++) many.book.apply(iocCheap(id));
    for (const state of [...states, many]) {
      const snap = state.book.snapshot();
      const levels = (ls: typeof snap.bids) => ls.map((l) => [l.price, l.orders.map((o) => [o.orderId, o.qty, o.participant, ...(o.postOnly === true ? ["postOnly"] : [])])]);
      const text = JSON.stringify({
        lastSeq: state.lastSeq,
        bids: levels(snap.bids),
        asks: levels(snap.asks),
        usedIds: state.book.usedIdList(),
        risk: canonicalRisk(state.risk),
        phase: canonicalPhase(state.phase),
      });
      expect(canonicalState(state)).toBe(text);
      expect(stateHash(state)).toBe(createHash("sha256").update(text).digest("hex"));
    }
  });
});
