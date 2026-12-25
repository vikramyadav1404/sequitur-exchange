// A market that a version before D70 has run. It refused some orders that the position limit allows. The log only has the orders,
// so this version would give their senders another answer afterwards, and that must not happen without a word.
// test/fixtures/market-before-d70 was made by that version: event 5 and event 6 are such orders, and both were refused.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { initialState, stepAndCompare, stepInPlace } from "../../src/engine/engine.js";
import { afterRecord, EMPTY_LOG, encodeEvent, scanLog } from "../../src/log/eventLog.js";
import { stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { amendMix } from "../../src/sim/amendMix.js";
import { randomCommands } from "../../src/sim/logText.js";
import { recoveryNotes } from "../../src/cli/market.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME, OtherRulesError, recover } from "../../src/storage/recovery.js";
import { encodeSnapshot, listSnapshots, readSnapshot, RULES, sameState, snapshotName, writeSnapshot } from "../../src/storage/snapshot.js";
import { participantId, type EngineCommand, type SeqNo } from "../../src/domain/types.js";
import { amend, amendWhole, buy, cancel, marketBuy, must, sell } from "../support/builders.js";
import { readText } from "../support/text.js";

const DIR = "data";
const FIXTURE = "test/fixtures/market-before-d70";
const SNAPSHOT = snapshotName(7);
const contents = (fs: MemoryFileSystem) => fs.list(DIR).map((name) => [name, fs.read(`${DIR}/${name}`)]);

/** The files of that market, as `change` leaves them. */
function oldMarket(change: (name: string, text: string) => string | undefined = (_name, text) => text, from = FIXTURE, snapshot = SNAPSHOT): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  for (const name of [LOG_NAME, snapshot]) {
    const text = change(name, name === LOG_NAME ? readText(`${from}/${name}`) : readFileSync(`${from}/${name}`, "utf8"));
    if (text === undefined) continue;
    fs.create(`${DIR}/${name}`);
    fs.append(`${DIR}/${name}`, text);
  }
  return fs;
}

/** A market of the older version, made here: `log` as it was written, and a snapshot with these orders refused. */
function madeByOld(log: readonly EngineCommand[], refused: readonly number[]): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  let end = EMPTY_LOG;
  let state = initialState();
  fs.create(`${DIR}/${LOG_NAME}`);
  log.forEach((command, i) => {
    const event = { seq: (i + 1) as SeqNo, ts: 0, command };
    fs.append(`${DIR}/${LOG_NAME}`, `${encodeEvent(event)}\n`);
    end = afterRecord(end, encodeEvent(event));
    state = stepInPlace(state, refused.includes(i + 1) ? { ...event, command: cancel(999) } : event).state; // both change nothing
  });
  writeSnapshot(fs, DIR, state, end.sum);
  return fs;
}

describe("a market with answers of an older version", () => {
  it("is refused as long as there is a snapshot that has them; nothing is changed, and a loss that is accepted does not help", () => {
    const withoutLog = (name: string, text: string) => (name === LOG_NAME ? text : text.replace(/,"log":"[0-9a-f]{8}"/, "")); // older still
    for (const fs of [oldMarket(), oldMarket(withoutLog)]) {
      const before = contents(fs);
      for (const acceptLoss of [false, true]) {
        expect(() => recover(fs, DIR, { acceptLoss })).toThrow(OtherRulesError);
        expect(() => DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" }, acceptLoss })).toThrow(OtherRulesError);
      }
      expect(contents(fs)).toEqual(before);
    }
    expect(() => recover(oldMarket(), DIR)).toThrow(
      "data/log.ndjson: this version gives other answers than the one that ran this market, from event 5 on. No file was changed.\n",
    );
  });

  it("without its snapshots it opens with the right rule, and says which orders have another answer now", () => {
    const fs = oldMarket((name, text) => (name === LOG_NAME ? text : undefined));
    const r = recover(fs, DIR);
    expect(r.decidedAnew).toEqual({ count: 2, first: [5, 6] });
    expect(recoveryNotes(r)).toEqual([
      "2 order(s) get another answer now than from an older version (D70, D74), the first one in event 5: if it ran this market then, their senders were told otherwise",
    ]);
    const old = readSnapshot(oldMarket(), `${DIR}/${SNAPSHOT}`);
    expect(old.ok && old.value.state.book.restingCount()).toBe(1); // only the last order, which was large enough
    expect(r.state.book.restingCount()).toBe(3); // now the two before it, too
  });

  it("is found also if the limit is one for a single trader, whatever else the config says", () => {
    const start = [buy(1, 100, 10, "bob"), sell(2, 100, 10, "alice")]; // alice -10, bob +10
    const alice = must(participantId("alice"));
    const other = must(participantId("carol"));
    const back = buy(3, 99, 2, "alice"); // -10 + 2 = -8: still beyond the limit, and refused by the older version
    for (const overrides of [[{ participant: alice, maxAbsPosition: 5 }], [{ participant: other, maxOrderQty: 7 }, { participant: alice, maxAbsPosition: 5 }]]) {
      const log: EngineCommand[] = [...start, { type: "ConfigSet", config: { overrides } }, back];
      expect(() => recover(madeByOld(log, [4]), DIR), JSON.stringify(overrides)).toThrow(OtherRulesError);
      expect(recover(madeByOld(log, []), DIR).from).toBe(snapshotName(4));
    }
  });

  it("counts all such orders and names the first five", () => {
    const log: EngineCommand[] = [buy(1, 100, 100, "bob"), sell(2, 100, 100, "alice"), { type: "ConfigSet", config: { maxAbsPosition: 5 } }];
    for (let id = 3; id <= 9; id++) log.push(buy(id, 99, 1, "alice"));
    const fs = madeByOld(log, []);
    for (const name of fs.list(DIR).filter((n) => n !== LOG_NAME)) fs.remove(`${DIR}/${name}`);
    expect(recover(fs, DIR).decidedAnew).toEqual({ count: 7, first: [4, 5, 6, 7, 8] });
  });

  it("opens as ever if all of its answers are still right", () => {
    const upTo = (n: number) => (name: string, text: string) => (name === LOG_NAME ? `${text.split("\n").slice(0, n).join("\n")}\n` : undefined);
    const fs = oldMarket(upTo(4));
    const { state, logEnd } = recover(fs, DIR);
    writeSnapshot(fs, DIR, state, logEnd.sum);
    const r = recover(fs, DIR);
    expect([r.from, r.replayed, r.decidedAnew.count, recoveryNotes(r)]).toEqual([snapshotName(4), 0, 0, []]);
  });
});

describe("a snapshot of a market whose position limit came late", () => {
  const limit = (max: number): EngineCommand => ({ type: "ConfigSet", config: { maxAbsPosition: max } });
  const rulesIn = (fs: MemoryFileSystem) =>
    listSnapshots(fs, DIR).map((name) => {
      const r = readSnapshot(fs, `${DIR}/${name}`);
      return r.ok ? r.value.rules : r.error;
    });
  const open = (fs: MemoryFileSystem) => DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" } });

  it("says by which rules it was made; every other one is written as before (D73)", () => {
    for (const [commands, rules] of [
      [[buy(1, 100, 5), limit(5)], RULES],
      [[limit(5), buy(1, 100, 5)], undefined], // in the first event, as the server does it
      [[buy(1, 100, 5), { type: "ConfigSet", config: { maxOrderQty: 5 } }], undefined],
      [[buy(1, 100, 5), { type: "ConfigSet", config: { overrides: [{ participant: must(participantId("alice")), maxAbsPosition: 5 }] } }], RULES],
    ] as [EngineCommand[], number | undefined][]) {
      const fs = new MemoryFileSystem();
      let ex = open(fs);
      for (const c of commands) ex.submit(c);
      ex.snapshot();
      expect(rulesIn(fs)).toEqual([rules]);
      expect(fs.read(`${DIR}/${snapshotName(2)}`)?.startsWith('{"v":2,')).toBe(rules !== undefined);
      // Also after a restart, from the snapshot and from the log alone.
      ex = open(fs);
      ex.submit(buy(2, 100, 1));
      ex.snapshot();
      expect(rulesIn(fs)).toEqual([rules, rules]);
      for (const name of fs.list(DIR).filter((n) => n !== LOG_NAME)) fs.remove(`${DIR}/${name}`);
      open(fs).snapshot();
      expect(rulesIn(fs)).toEqual([rules]);
    }
  });

  it("is compared with the log only once if an older version has written it", () => {
    const fs = madeByOld([buy(1, 100, 5, "alice"), sell(2, 100, 5, "bob"), limit(5), buy(3, 99, 1, "bob")], []);
    expect([rulesIn(fs), recover(fs, DIR).compared]).toEqual([[undefined], true]);
    const first = open(fs);
    expect([first.recovered.compared, rulesIn(fs)]).toEqual([true, [RULES]]);
    const second = open(fs);
    expect([second.recovered.compared, second.recovered.from]).toEqual([false, snapshotName(4)]);
    expect(stateHash(second.current())).toBe(stateHash(first.current()));
  });

  it("is compared again if an older version has run the market in between", () => {
    const old = madeByOld([buy(1, 100, 10, "bob"), sell(2, 100, 10, "alice"), limit(5), buy(3, 99, 2, "alice")], [4]);
    const now = new MemoryFileSystem(); // its first three events, with a snapshot of this version
    const ex = open(now);
    for (const c of [buy(1, 100, 10, "bob"), sell(2, 100, 10, "alice"), limit(5)]) ex.submit(c);
    ex.snapshot();
    old.create(`${DIR}/${snapshotName(3)}`);
    old.append(`${DIR}/${snapshotName(3)}`, now.read(`${DIR}/${snapshotName(3)}`) as string);
    expect(() => recover(old, DIR)).toThrow(OtherRulesError);
  });
});

// test/fixtures/market-before-d74 was made by the version before D74. Alice has sold 2^53 - 1 lots there, and then 5 more: event 3, and
// Bob has bought them: event 4. That version had rounded both positions.
describe("a market with a position above 2^53 - 1 lots", () => {
  const older = (change?: (name: string, text: string) => string | undefined) => oldMarket(change, "test/fixtures/market-before-d74", snapshotName(5));

  it("is refused as long as there is a snapshot of it, and nothing is changed", () => {
    const fs = older();
    const before = contents(fs);
    expect(() => recover(fs, DIR)).toThrow(OtherRulesError);
    expect(() => recover(fs, DIR)).toThrow("gives other answers than the one that ran this market, from event 3 on. No file was changed.\n");
    expect(contents(fs)).toEqual(before);
  });

  it("without the snapshot it opens with exact positions, and says which orders are refused now", () => {
    const r = recover(older((name, text) => (name === LOG_NAME ? text : undefined)), DIR);
    expect(r.decidedAnew).toEqual({ count: 2, first: [3, 4] });
    expect(Object.fromEntries(r.state.risk.positions)).toEqual({ alice: -Number.MAX_SAFE_INTEGER, bob: Number.MAX_SAFE_INTEGER });
  });

  it("a market with so many lots is compared with its log once, and then its snapshot says by which rules it was made", () => {
    const large = Number.MAX_SAFE_INTEGER;
    const fs = madeByOld([buy(1, 100, large, "alice"), buy(2, 90, 1, "bob"), cancel(1), buy(3, 100, large, "alice")], []);
    const open = () => DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "none" } });
    expect([open().recovered.compared, open().recovered.compared]).toEqual([true, false]);
    // With one lot less than that nothing can have been rounded.
    const few = madeByOld([buy(1, 100, large - 1, "alice"), buy(2, 90, 1, "bob"), cancel(1)], []);
    expect(recover(few, DIR).compared).toBe(false);
  });

  it("a snapshot of the version in between is good enough, if only a position limit came late", () => {
    const fs = madeByOld([buy(1, 100, 5, "alice"), sell(2, 100, 5, "bob"), { type: "ConfigSet", config: { maxAbsPosition: 5 } }, cancel(9)], []);
    const { state, logEnd } = recover(fs, DIR);
    writeSnapshot(fs, DIR, state, logEnd.sum, undefined, 70);
    expect(recover(fs, DIR).compared).toBe(false);
  });
});

describe("stepAndCompare", () => {
  const after = (commands: EngineCommand[]): boolean => {
    let state = initialState();
    let last = false;
    commands.forEach((command, i) => {
      const r = stepAndCompare(state, { seq: (i + 1) as SeqNo, ts: 0, command });
      [state, last] = [r.state, r.decidedAnew];
    });
    return last;
  };
  const limit = (max: number): EngineCommand => ({ type: "ConfigSet", config: { maxAbsPosition: max } });
  const short = [buy(1, 100, 10, "bob"), sell(2, 100, 10, "alice"), limit(5)]; // alice -10, bob +10

  it("names exactly the orders that are accepted now and were refused before", () => {
    expect(after([...short, buy(3, 99, 4, "alice")])).toBe(true); // -10 + 4 = -6
    expect(after([...short, buy(3, 99, 5, "alice")])).toBe(false); // -5: accepted before, too
    expect(after([...short, sell(3, 101, 14, "bob")])).toBe(false);
    expect(after([...short, sell(3, 101, 4, "bob")])).toBe(true);
    expect(after([...short, sell(3, 101, 1, "alice")])).toBe(false); // refused then and now
    expect(after([...short, marketBuy(3, 1, "alice")])).toBe(true);
    expect(after([...short, buy(3, 99, 7, "alice"), amend(3, { qty: 2 })])).toBe(true);
    expect(after([...short, buy(3, 99, 7, "alice"), cancel(3)])).toBe(false);
    expect(after([...short, buy(1, 99, 4, "alice")])).toBe(false); // a duplicate: another reason, but refused as before
    expect(after([...short, { type: "PhaseChange", to: "Closed" }, buy(3, 99, 4, "alice")])).toBe(false);
  });

  it("says nothing about an amend that names the whole order: no older version has ever answered one (D87)", () => {
    // Beyond the limit by a limit that was lowered: the same change was refused before D70 if it named what should be left.
    const large = [...short, buy(3, 99, 7, "alice")];
    expect(after([...large, amend(3, { qty: 2 })])).toBe(true);
    expect(after([...large, amendWhole(3, 2)])).toBe(false);
  });

  it("is the same step as stepInPlace", () => {
    for (const make of [randomCommands, amendMix]) for (let seed = 1; seed <= 40; seed++) {
      let [a, b] = [initialState(), initialState()];
      make(seed, 200).forEach((command, i) => {
        const event = { seq: (i + 1) as SeqNo, ts: 0, command };
        const [x, y] = [stepInPlace(a, event), stepAndCompare(b, event)];
        expect(y.outputs).toEqual(x.outputs);
        [a, b] = [x.state, y.state];
      });
      expect(encodeSnapshot(b)).toBe(encodeSnapshot(a));
    }
  });
});

describe("sameState", () => {
  it("sees everything that a snapshot holds", () => {
    const build = (commands: EngineCommand[]) => {
      let state = initialState();
      commands.forEach((command, i) => (state = stepInPlace(state, { seq: (i + 1) as SeqNo, ts: 0, command }).state));
      return state;
    };
    const base = [buy(1, 100, 5), sell(2, 100, 2), buy(3, 98, 1), cancel(3)];
    expect(sameState(build(base), build(base))).toBe(true);
    const owner = [buy(1, 100, 5), sell(2, 100, 2), buy(3, 98, 1, "bob"), cancel(3)]; // only who had the cancelled order
    const filled = [buy(1, 100, 6), sell(2, 100, 3), sell(3, 105, 1), cancel(3)];
    expect(stateHash(build(owner))).toBe(stateHash(build(base)));
    expect([owner, filled, base.slice(0, 3)].map((c) => sameState(build(c), build(base)))).toEqual([false, false, false]);
    const limited = (max: number): EngineCommand[] => [...base, { type: "ConfigSet", config: { maxAbsPosition: max } }];
    expect([5, 6].map((max) => sameState(build(limited(max)), build(limited(5))))).toEqual([true, false]);
    // Only which of two orders has traded before is different, and nothing else.
    const one = [buy(1, 100, 5), buy(3, 100, 5), sell(2, 100, 2), amend(3, { qty: 4 }), amend(3, { qty: 3 }), amend(3, { qty: 3 })];
    const two = [buy(3, 100, 5), buy(1, 100, 5), sell(2, 100, 2), amend(3, { qty: 4 }), amend(3, { qty: 3 }), amend(1, { qty: 3 })];
    expect(stateHash(build(one))).toBe(stateHash(build(two)));
    expect(sameState(build(one), build(two))).toBe(false);
    // The same in a market with so many ids that they are looked at in more than one piece.
    const many = (first: string) => build(Array.from({ length: 8000 }, (_, i) => [buy(i + 1, 100, 5, i === 0 ? first : "alice"), cancel(i + 1)]).flat());
    expect(sameState(many("alice"), many("alice"))).toBe(true);
    expect(sameState(many("alice"), many("bob"))).toBe(false);
  });
});
