// The table of refs (D80): it answers like a Map of all refs, also after a restart, and when hashes are equal.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParticipantId } from "../../src/domain/types.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { crc32 } from "../../src/log/crc32.js";
import { PARTS, RefHash, RefTable } from "../../src/server/refTable.js";
import { Rand } from "../../src/sim/rand.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { buy, DIR, join, ManualClock, openMarket } from "../support/server.js";

afterEach(() => void vi.restoreAllMocks());

describe("the table of refs", () => {
  it("answers like a Map, while it grows (fixed seed)", () => {
    const rand = new Rand(80);
    const table = new RefTable();
    const hash = new RefHash(rand.int(0, 2 ** 31), rand.int(0, 2 ** 31));
    const all: string[] = [""];
    const find = (sender: string, ref: string) => {
      const h = hash.sender(sender).ref(ref);
      return table.find(h.part(), h.tag(), (seq) => all[seq] === `${sender}/${ref}`);
    };
    for (let seq = 1; seq <= 60_000; seq++) {
      const [sender, ref] = [`trader-${rand.int(1, 50)}`, `r${seq.toString(36)}`];
      expect(find(sender, ref)).toBeUndefined();
      const h = hash.sender(sender).ref(ref);
      table.add(h.part(), h.tag(), seq);
      all.push(`${sender}/${ref}`);
      const old = rand.int(1, seq);
      const [s, r] = (all[old] as string).split("/") as [string, string];
      expect(find(s, r)).toBe(old);
      expect(find(`${s}x`, r)).toBeUndefined();
    }
    expect(table.size()).toBe(60_000);
    expect(table.bytes() / table.size()).toBeLessThan(33); // 12 bytes in a table that is at least three eighths full
  });

  it("asks for every command with the same hash, and the newest one that is right counts", () => {
    const table = new RefTable();
    for (let seq = 1; seq <= 40; seq++) table.add(3, 77, seq);
    const asked: number[] = [];
    expect(table.find(3, 77, (seq) => (asked.push(seq), seq === 9 || seq === 4))).toBe(9);
    expect(asked.length).toBeLessThanOrEqual(40);
    expect(table.find(3, 77, () => false)).toBeUndefined();
    expect(table.find(3, 78, () => true)).toBeUndefined();
    expect(table.find(PARTS - 1, 77, () => true)).toBeUndefined();
  });

  it("a hash is the same from texts and from bytes, says where a name ends, and depends on both seeds", () => {
    const h = new RefHash(1, 2);
    const both = (x: RefHash) => [x.part(), x.tag()];
    const bytes = new TextEncoder().encode("..Asha r1..");
    expect(both(h.senderBytes(bytes, 2, 6).refBytes(bytes, 7, 9))).toEqual(both(h.sender("Asha").ref("r1")));
    const texts = [["ab", "c"], ["a", "bc"], ["", "abc"]].map(([s, r]) => both(h.sender(s as string).ref(r as string))[1]);
    expect(new Set(texts).size).toBe(3);
    expect(both(new RefHash(1, 3).sender("ab").ref("c"))[1]).not.toBe(texts[0]);
  });

  it("spreads similar refs over all parts", () => {
    const h = new RefHash(123, 456);
    const parts = new Array<number>(PARTS).fill(0);
    const tags = new Set<number>();
    for (let i = 0; i < 100_000; i++) {
      h.sender("trader-1").ref(`r${i}`);
      parts[h.part()] = (parts[h.part()] as number) + 1;
      tags.add(h.tag());
    }
    expect([Math.min(...parts) > 250, Math.max(...parts) < 550, tags.size > 99_900]).toEqual([true, true, true]); // about 391 each
  });
});

describe("a market that is opened again", () => {
  // With all hashes the same, only the log can tell the refs apart. (For a real server that never happens, but a few equal ones do.)
  it.each([["", false], [", also if all refs have the same hash", true]])("knows every ref of every kind of command, whoever sent it and whether a snapshot has it or not%s", (_, same) => {
    if (same) for (const what of ["part", "tag"] as const) vi.spyOn(RefHash.prototype, what).mockReturnValue(7);
    const fs = new MemoryFileSystem();
    const clock = new ManualClock();
    let m = openMarket(fs, clock);
    const { who: asha } = join(m, "Asha");
    const { who: ravi } = join(m, "Ravi");
    const sent: [ParticipantId, object, boolean, number][] = [];
    let orders = 0; // each one has a number, with a ref or without one
    const send = (who: ParticipantId, body: object, operator = false) => {
      clock.ms += 1_000;
      const r = m.submit(who, body, operator);
      if (!r.ok) throw new Error(r.error);
      if ((body as { type: string }).type.startsWith("New")) orders++;
      if ("ref" in body) sent.push([who, body, operator, r.value]);
    };
    const check = () => {
      const last = m.last();
      for (const [who, body, operator, seq] of sent) {
        expect(m.submit(who, body, operator)).toEqual({ ok: true, value: seq });
        // The same ref from somebody else is another command.
        const other = who === asha ? ravi : asha;
        if (!operator && !("orderId" in body)) expect(m.submit(other, { ...body, qty: 0 })).toMatchObject({ ok: false, why: "bad request" });
        expect(m.submit(who, { ...body, extra: 1 }, operator)).toMatchObject({ ok: false, why: "used" });
      }
      expect([m.last(), m.refs().refs]).toEqual([last, sent.length]);
      clock.ms += 10_000;
      expect(m.prepare(asha, buy(1, 1))).toMatchObject({ ok: true, value: { command: { orderId: orders + 1 } } });
    };
    for (let round = 0; round < 4; round++) {
      for (const who of [asha, ravi]) {
        const own = m.last();
        send(who, buy(90 + round, 5, { ref: `new-${who}-${round}` }));
        const orderId = orders;
        send(who, { type: "Amend", orderId, newTotalQty: 3, ref: `amend-${who}-${round}` });
        send(who, { type: "Amend", orderId, newPrice: Number.MAX_SAFE_INTEGER, ref: `far-${who}-${round}` }); // too long a number for the short way
        // Orders that never have an owner in the book: nobody sells for so little, and from the second round on that many lots are refused.
        send(who, { type: "NewFOK", side: "Buy", price: 1, qty: 1, ref: `fok-${who}-${round}` });
        send(who, buy(90 + round, 1_000, { ref: `large-${who}-${round}` }));
        send(who, buy(80, 1));
        send(who, buy(80, 1, { postOnly: true, ref: `post-${who}-${round}` })); // the short way leaves these, too
        if (round % 2 === 0) send(who, { type: "Cancel", orderId, ref: `cancel-${who}-${round}` });
        expect(m.last()).toBeGreaterThan(own);
      }
      send(asha, { type: "ConfigSet", config: { maxOrderQty: 50 + round }, ref: `config-${round}` }, true);
      check();
      if (round === 1) m.close(); // with a snapshot
      m = openMarket(fs, clock);
      check();
    }
  });

  it("knows the ref of a cancel and of an amend that another program has written in its own way", () => {
    const fs = new MemoryFileSystem();
    const m = openMarket(fs);
    const { who } = join(m, "Asha");
    m.submit(who, buy(90, 5));
    // Another order of the fields: the short way of the reader leaves such a record to the long one.
    for (const [seq, ref, command] of [[3, "a1", '{"orderId":1,"type":"Amend","newTotalQty":4}'], [4, "c1", '{"orderId":1,"type":"Cancel"}']] as const) {
      const body = `{"v":3,"seq":${seq},"ts":1000000,"ref":"${ref}","command":${command}}`;
      fs.append(`${DIR}/log.ndjson`, `${body.slice(0, -1)},"crc":"${crc32(body)}"}\n`);
    }
    const again = openMarket(fs);
    expect(again.last()).toBe(4);
    expect(again.submit(who, { type: "Amend", orderId: 1, newTotalQty: 4, ref: "a1" })).toEqual({ ok: true, value: 3 });
    expect(again.submit(who, { type: "Cancel", orderId: 1, ref: "c1" })).toEqual({ ok: true, value: 4 });
    expect(again.last()).toBe(4);
  });

  it("opens also if somebody has once cancelled an order that never was: such a ref belongs to nobody", () => {
    const fs = new MemoryFileSystem();
    const { who } = join(openMarket(fs), "Asha"); // the server itself refuses this, but other programs write logs as well
    const log = DurableExchange.open(fs, DIR, new ManualClock(), { durability: { kind: "per-event" } });
    log.submit({ type: "NewLimit", orderId: 1, participant: who, side: "Buy", price: 90, qty: 5 } as never, "r1" as never);
    for (const [ref, more] of [["r2", { type: "Cancel" }], ["r3", { type: "Amend", newPrice: Number.MAX_SAFE_INTEGER }]] as const) log.submit({ orderId: 99, ...more } as never, ref as never);
    const m = openMarket(fs);
    expect([m.last(), m.refs().refs]).toEqual([4, 3]);
    expect(m.submit(who, buy(90, 5, { ref: "r1" }))).toEqual({ ok: true, value: 2 });
    for (const ref of ["r2", "r3"]) expect(m.submit(who, buy(91, 1, { ref }))).toMatchObject({ ok: true }); // free for her
    expect(m.last()).toBe(6);
  });
});
