// The short way of recovery (D78): what a snapshot stands for is checked, but not parsed again. It has to end exactly like the long way in
// every case, also when something is wrong. With `each` recovery always goes the long way, so both can be compared.

import { afterEach, describe, expect, it, vi } from "vitest";
import { isNewOrder, type EngineCommand, type ParticipantId, type SequencedEvent } from "../../src/domain/types.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { crc32 } from "../../src/log/crc32.js";
import { encodeEventV2, parseEventLine } from "../../src/log/eventLog.js";
import { QuickRecord } from "../../src/log/quickRecord.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { haltMix } from "../../src/sim/haltMix.js";
import { randomCommands } from "../../src/sim/logText.js";
import { Rand } from "../../src/sim/rand.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME, recover, type RecoverOptions } from "../../src/storage/recovery.js";
import { encodeSnapshot, snapshotName } from "../../src/storage/snapshot.js";

const DIR = "data";
const LOG = `${DIR}/${LOG_NAME}`;
const read = (fs: MemoryFileSystem) => fs.read(LOG) as string;
const linesOf = (fs: MemoryFileSystem) => read(fs).split("\n").slice(0, -1);
const withLog = (fs: MemoryFileSystem, text: string): MemoryFileSystem => {
  const copy = fs.copy();
  copy.create(LOG);
  copy.append(LOG, text);
  return copy;
};

function market(seed: number, n: number, every: number, withRefs = true, make: (seed: number, n: number) => EngineCommand[] = randomCommands): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  const ex = DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" }, snapshotEvery: every });
  make(seed, n).forEach((c, i) => ex.submit(c, withRefs && i % 2 === 0 ? (`r${i}` as never) : undefined));
  return fs;
}

/** Everything that recovery says and does, as one text; and how many events it has given to `each`. */
function outcome(fs: MemoryFileSystem, more: RecoverOptions): string {
  const copy = fs.copy();
  let result: unknown;
  try {
    const { state, events, watch, ...r } = recover(copy, DIR, more);
    result = { ...r, state: encodeSnapshot(state), events: events.length, needed: watch.needed() };
  } catch (e) {
    result = `${(e as Error).constructor.name}: ${(e as Error).message}`;
  }
  return JSON.stringify([result, copy.list(DIR).map((name) => [name, copy.read(`${DIR}/${name}`)])]);
}
const expectSame = (fs: MemoryFileSystem, what: string): string => {
  for (const acceptLoss of [false, true]) expect(outcome(fs, { acceptLoss }), what).toBe(outcome(fs, { acceptLoss, each: () => {} }));
  return outcome(fs, {});
};

afterEach(() => void vi.restoreAllMocks());

describe("the short way of recovery", () => {
  it("ends like the long way for random markets, wherever the snapshots are", () => {
    for (let seed = 1; seed <= 25; seed++) for (const every of [7, 40, 60, 1000]) expectSame(market(seed, 60, every), `seed ${seed}, every ${every}`);
  });

  it("the same where orders are changed while they are filled, by the whole quantity and as in older logs (D87)", () => {
    for (let seed = 1; seed <= 25; seed++) for (const every of [7, 40, 1000]) expectSame(market(seed, 60, every, true, amendMix), `amendMix, seed ${seed}, every ${every}`);
  });

  it("the same where the market is halted and orders are cancelled all at once (D88)", () => {
    for (let seed = 1; seed <= 25; seed++) for (const every of [7, 40, 1000]) expectSame(market(seed, 60, every, true, haltMix), `haltMix, seed ${seed}, every ${every}`);
  });

  it("the same where traders are disabled and come back (D92)", () => {
    for (let seed = 1; seed <= 25; seed++) for (const every of [7, 40, 1000]) expectSame(market(seed, 60, every, true, (s, n) => haltMix(s, n, true)), `haltMix with disabled traders, seed ${seed}, every ${every}`);
  });

  it("ends like the long way for a log with a flipped bit, a missing or doubled record, or a changed one with a right checksum (fixed seeds)", () => {
    const rand = new Rand(5);
    let refused = 0;
    for (let i = 0; i < 400; i++) {
      const fs = market(rand.int(1, 30), 40, rand.pick([10, 20, 40]));
      const text = read(fs);
      const lines = linesOf(fs);
      const k = rand.int(0, lines.length - 1);
      const body = (line: string) => `${line.slice(0, line.lastIndexOf(',"crc"'))}}`;
      const changed = rand.weighted<() => string>([
        [4, () => ((at) => text.slice(0, at) + String.fromCharCode(text.charCodeAt(at) ^ (1 << rand.int(0, 6))) + text.slice(at + 1))(rand.int(0, text.length - 1))],
        [1, () => [...lines.slice(0, k), ...lines.slice(k + 1), ""].join("\n")],
        [1, () => [...lines.slice(0, k), lines[k], ...lines.slice(k), ""].join("\n")],
        [1, () => text.slice(0, rand.int(0, text.length))],
        [2, () => ((b) => [...lines.slice(0, k), `${b.slice(0, -1)},"crc":"${crc32(b)}"}`, ...lines.slice(k + 1), ""].join("\n"))(body(lines[k] as string).replace(/"(qty|price|orderId|ts)":\d/, (m) => m.slice(0, -1) + rand.int(0, 9)))],
        [1, () => lines.map((l) => `${encodeEventV2((parseEventLine(l) as { value: SequencedEvent }).value)}\n`).join("")],
      ])();
      if (/Error/.test(expectSame(withLog(fs, changed), `change ${i}`))) refused++;
    }
    expect(refused).toBeGreaterThan(200);
  });

  it("really is taken: nothing of the snapshot's part is made into an event, and what comes behind it is", () => {
    const fs = market(3, 60, 40);
    const made = vi.spyOn(QuickRecord.prototype, "event");
    const read = vi.spyOn(QuickRecord.prototype, "read");
    expect(recover(fs, DIR)).toMatchObject({ from: snapshotName(40), replayed: 20 });
    expect(made.mock.calls.length).toBeLessThanOrEqual(20);
    expect(made.mock.calls.length).toBeGreaterThan(5);
    expect(read.mock.calls.length).toBeLessThan(80); // each of the 60 records once, and not all of them again
    for (let seed = 1; seed <= 30; seed++) {
      const other = market(seed, 60, 40);
      made.mockClear();
      read.mockClear();
      expect(recover(other, DIR).from).toBe(snapshotName(40));
      expect([read.mock.calls.length, made.mock.calls.length <= 20], `seed ${seed}`).toEqual([60, true]);
    }
  });

  it("is not taken if somebody wants every event", () => {
    const fs = market(3, 60, 40);
    const seen: number[] = [];
    recover(fs, DIR, { each: (event) => seen.push(event.seq) });
    expect(seen).toEqual(Array.from({ length: 60 }, (_, k) => k + 1));
  });

  it("counts the lots of the snapshot's part once, so it knows if older versions have rounded something (D74)", () => {
    const run = (qty: number, price: number): MemoryFileSystem => {
      const fs = new MemoryFileSystem();
      const ex = DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" }, snapshotEvery: 12 });
      for (let i = 1; i <= 12; i++) ex.submit({ type: "NewLimit", orderId: i, participant: "Asha", side: "Buy", price, qty } as never);
      return fs;
    };
    const needed = (fs: MemoryFileSystem) => [{}, { each: () => {} }].map((options) => recover(fs.copy(), DIR, options).watch.needed());
    for (const [share, wanted] of [[11, 74], [20, 0]] as const) { // 15 digits: usual records
      const qty = Math.floor(Number.MAX_SAFE_INTEGER / share);
      const fs = run(qty, 100);
      expect(needed(fs)).toEqual([wanted, wanted]);
      // The same if the short way has seen all of these records before it gives up, because the snapshot is from another log.
      const other = withLog(fs, read(run(qty, 101)));
      expect(recover(other.copy(), DIR).from).toBe("empty");
      expect(needed(other)).toEqual([wanted, wanted]);
    }
  });

  it("counts the lots of changed orders as well", () => {
    const most = Number.MAX_SAFE_INTEGER; // 16 digits: no usual record
    const needed = (first: number, second: number): number => {
      const fs = new MemoryFileSystem();
      const ex = DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" }, snapshotEvery: 1_000 });
      ["Asha", "Ravi"].forEach((participant, k) => ex.submit({ type: "NewLimit", orderId: k + 1, participant, side: "Buy", price: 10, qty: 1 } as never));
      [first, second].forEach((newQty, k) => ex.submit({ type: "Amend", orderId: k + 1, newQty } as never));
      ex.submit({ type: "Amend", orderId: 1, newPrice: 9 } as never);
      return recover(fs, DIR).watch.needed();
    };
    expect([needed(most, most), needed(most - 2, 1), needed(5, 6)]).toEqual([74, 74, 0]);
  });

  it("gives a reader the same records as the long way, and the owners that count", () => {
    for (let seed = 1; seed <= 20; seed++) {
      for (const every of [20, 60, 1000]) {
        const seen = (fs: MemoryFileSystem) => {
          let list: unknown[] = [];
          recover(fs, DIR, {
            follow: (ownerOf) => {
              list = [];
              const add = (e: SequencedEvent, length: number) => list.push([e, length, "orderId" in e.command && !("participant" in e.command) ? ownerOf(e.command.orderId) : undefined]);
              return { quick: (r, bytes, length) => add(r.event(bytes), length), event: (e, line) => add(e, line.length + 1) };
            },
          });
          return list as [SequencedEvent, number, ParticipantId | undefined][];
        };
        const fs = market(seed, 60, every);
        const list = seen(fs);
        const owner = new Map<number, ParticipantId>();
        expect(list.map(([e, length]) => [e, length])).toEqual(linesOf(fs).map((l) => [(parseEventLine(l) as { value: SequencedEvent }).value, l.length + 1]));
        const { state, from } = recover(fs, DIR);
        const upTo = from === "empty" ? 0 : Number(/\d+/.exec(from)?.[0]);
        const { book } = recover(withLog(fs, linesOf(fs).slice(0, upTo).map((l) => `${l}\n`).join("")), DIR, { acceptLoss: true }).state;
        for (const [{ seq, command }, , who] of list) {
          if (isNewOrder(command)) owner.set(command.orderId, command.participant);
          else if (who !== undefined && "orderId" in command) expect(who).toBe(state.book.ownerOf(command.orderId));
          // What the snapshot knows is known at once, so nobody has to remember these questions until the end.
          if (seq <= upTo && "orderId" in command && !("participant" in command)) expect(who).toBe(book.ownerOf(command.orderId));
        }
      }
    }
  });
});
