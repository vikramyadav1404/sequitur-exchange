// Participant ids, ids on Accepted/Rejected, participant in snapshots and hash.

import { describe, expect, it } from "vitest";
import { participantId } from "../../src/domain/types.js";
import { LiveExchange } from "../../src/exchange/liveExchange.js";
import { MemoryLogWriter } from "../../src/log/eventLog.js";
import { stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { accepted, BOOKS, buy, cancel, fill, postBuy, rejectedDuplicate, rejectedUnknown, run, sell, who } from "../support/builders.js";
import { canonicalState } from "../../src/replay/replay.js";

describe("participantId (D19)", () => {
  it("accepts 1-32 chars of letters, digits, space, _ . - with no space at the ends", () => {
    for (const good of ["a", "P1", "alice", "Desk 7", "mm.bot-2_x", "x".repeat(32)]) expect(participantId(good).ok).toBe(true);
  });
  it("rejects empty, too long, padded or odd characters", () => {
    for (const bad of ["", " a", "a ", "x".repeat(33), "a/b", "émile", "a\nb"]) expect(participantId(bad).ok).toBe(false);
  });
});

describe.each(BOOKS)("%s book - participants and output ids", (_name, makeBook) => {
  it("Accepted and Rejected carry the order id of their command", () => {
    const book = makeBook();
    expect(run(book, [buy(1, 100, 1), buy(1, 100, 1), cancel(9)])).toEqual([[accepted(1)], [rejectedDuplicate(1)], [rejectedUnknown(9)]]);
  });

  it("a resting order keeps its participant, also after a partial fill", () => {
    const book = makeBook();
    const out = run(book, [sell(1, 100, 5, "alice"), buy(2, 100, 2, "bob")]);
    expect(out[1]).toEqual([accepted(2), fill(1, 2, 100, 2)]);
    expect(book.snapshot().asks).toEqual([{ price: 100, orders: [{ orderId: 1, qty: 3, participant: who("alice") }] }]);
  });

  it("the unfilled rest of a limit order rests with the taker's participant", () => {
    const book = makeBook();
    run(book, [sell(1, 100, 2, "alice"), buy(2, 101, 5, "bob")]);
    expect(book.snapshot().bids).toEqual([{ price: 101, orders: [{ orderId: 2, qty: 3, participant: who("bob") }] }]);
  });
});

describe("state hash covers the participant (D23)", () => {
  it("same book except for who owns an order gives a different hash", () => {
    const a = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    const b = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    a.submit(buy(1, 100, 5, "alice"));
    b.submit(buy(1, 100, 5, "bob"));
    expect(stateHash(a.current())).not.toBe(stateHash(b.current()));
  });
});

describe("state hash covers the post-only flag of a resting order (D29)", () => {
  it("a resting post-only order hashes differently from a plain limit order", () => {
    const a = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    const b = new LiveExchange(new FakeClock(), new MemoryLogWriter());
    a.submit(postBuy(1, 100, 5));
    b.submit(buy(1, 100, 5));
    expect(canonicalState(a.current())).toBe(
      '{"lastSeq":1,"bids":[[100,[[1,5,"P1","postOnly"]]]],"asks":[],"usedIds":[1],"risk":{"config":[null,null,null,[]],"positions":[],"lastTradePrice":null},"phase":["Continuous"]}',
    );
    expect(stateHash(a.current())).not.toBe(stateHash(b.current()));
  });
});
