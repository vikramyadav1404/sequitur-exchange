// A market that the version before D88 has run: amends by the whole quantity, and an auction with an order that waits for the uncross. Nothing
// about it may change because there are halts now. test/fixtures/market-before-d88 was made by that version: eleven events of three traders and a
// snapshot in the middle of the auction. The answers and the hashes below are what that version said.

import { describe, expect, it } from "vitest";
import { initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { parseLog } from "../../src/log/eventLog.js";
import { canonicalState, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME } from "../../src/storage/recovery.js";
import { snapshotName } from "../../src/storage/snapshot.js";
import { cancelEverybody, halt, resume } from "../support/builders.js";
import { readText } from "../support/text.js";

const DIR = "data";
const FIXTURE = "test/fixtures/market-before-d88";
const SNAPSHOT = snapshotName(8);
const SAID: readonly (readonly [hash: string, outputs: string])[] = [
  ["242347f046296257279f6396e6b40d069dcc25d58ca6181ac39ca96a02ba0764", '[{"type":"Accepted","orderId":1}]'],
  ["a7f843a8bff4303a04db0b260d74218bf8c22f030073f1c34b2a218b16c5891b", '[{"type":"Accepted","orderId":2},{"type":"Fill","makerId":1,"takerId":2,"price":100,"qty":4}]'],
  ["280a8698fac2f9979172a8e2d12d88a89c656eb8771b26e208279e0fc8df950f", '[{"type":"Amended","orderId":1,"side":"Buy","price":100,"qty":4,"filled":4}]'],
  ["6774aa7e41b2770ba4935af2c786ae7717bc7eea9570ab2e206206db5a5f8d87", '[{"type":"Accepted","orderId":3}]'],
  ["a8488d8921779c6045ebe92d7d0c76b22e0b40afec48bf92a3efbed2ea2e982f", '[{"type":"PhaseChanged","phase":"AuctionInput"}]'],
  ["9e7342cf0a1384f787fa33998331716709940dc06fb81bb220d253aad1b5d774", '[{"type":"Accepted","orderId":4}]'],
  ["108c94be13f88b939a6c1ec71e36c72a5624cf7a125492d6476b56a888de2f38", '[{"type":"Amended","orderId":1,"side":"Buy","price":102,"qty":5,"filled":4}]'],
  ["9f3986f883c8917253cf26658d67da5e277f0b13e634d6aa1eb772bfa8fa9f50", '[{"type":"PhaseChanged","phase":"AuctionNoCancel"}]'],
  ["1798f325b0384fadeca25bd72582b1d48fd31535e3246ccf7f0bd805d20a3091", '[{"type":"Accepted","orderId":5}]'],
  ["0e56375fec366e8a54a9af2709e0988d52f4fdddf2d47b4bd9f43d243775a3b3", '[{"type":"PhaseChanged","phase":"AuctionRandomClose"}]'],
  // The close is due at the event of the cancel, so it comes before it.
  ["f377574f82a8773fb9d2b689a9d55f3f189027764b2fc92059ad5efe41f97c14", '[{"type":"Uncrossed","price":102,"volume":6},{"type":"Fill","makerId":5,"takerId":4,"price":102,"qty":3,"auction":true},{"type":"Fill","makerId":5,"takerId":1,"price":102,"qty":3,"auction":true},{"type":"PhaseChanged","phase":"Closed"},{"type":"Cancelled","orderId":3,"remainingQty":5}]'],
];

/** The files of that market, or only its log. */
function oldMarket(names: readonly string[]): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  for (const name of names) {
    fs.create(`${DIR}/${name}`);
    fs.append(`${DIR}/${name}`, readText(`${FIXTURE}/${name}`));
  }
  return fs;
}
const open = (fs: MemoryFileSystem, largeSnapshots?: number) =>
  DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "per-event" }, snapshotEvery: 100, ...(largeSnapshots === undefined ? {} : { largeSnapshots }) });

describe("a market from before there were halts (D88)", () => {
  it("gives the answers and the state hashes that the older version gave, after every event", () => {
    const events = parseLog(readText(`${FIXTURE}/${LOG_NAME}`));
    if (!events.ok) throw new Error(events.error.join("\n"));
    let state: EngineState = initialState();
    for (const e of events.value) {
      const r = stepInPlace(state, e);
      state = r.state;
      expect([stateHash(state), JSON.stringify(r.outputs)], `after event ${e.seq}`).toEqual(SAID[e.seq - 1]);
    }
    expect(state.lastSeq).toBe(SAID.length);
  });

  it("opens from its own snapshot, with every byte as it was, and can be halted, emptied and opened again from now on", () => {
    for (const names of [[LOG_NAME, SNAPSHOT], [LOG_NAME]]) {
      const fs = oldMarket(names);
      const ex = open(fs);
      expect(ex.recovered).toMatchObject({ from: names.length === 2 ? SNAPSHOT : "empty", skippedSnapshots: [] });
      expect(stateHash(ex.current())).toBe(SAID.at(-1)?.[0]);
      for (const name of names) expect(fs.read(`${DIR}/${name}`)).toBe(readText(`${FIXTURE}/${name}`));

      expect(ex.submit(halt).outputs).toEqual([{ type: "Halted", since: 12 }]);
      expect(ex.submit(cancelEverybody).outputs).toEqual([{ type: "Cancelled", orderId: 1, remainingQty: 2 }, { type: "AllCancelled", orders: 1 }]);
      expect(open(fs).current().haltedAt).toBe(12);
      expect(stateHash(open(fs).current())).toBe(stateHash(ex.current()));
    }
  });

  it("only a halted market has something in its state and its snapshots that the older version does not know", () => {
    const fs = oldMarket([LOG_NAME]);
    const ex = open(fs, 1);
    const inSnapshot = () => Object.keys(JSON.parse((fs.read(`${DIR}/${ex.snapshot()}`) as string).split("\n")[0] as string) as object);
    const usual = [inSnapshot(), Object.keys(JSON.parse(canonicalState(ex.current())) as object)];
    expect(usual).toEqual([["v", "lastSeq", "hash", "log", "risk", "phase", "filledCounts", "names"], ["lastSeq", "bids", "asks", "usedIds", "risk", "phase", "filled"]]);
    ex.submit(halt);
    expect([inSnapshot(), canonicalState(ex.current()).slice(-13)]).toEqual([["v", "lastSeq", "hash", "log", "risk", "phase", "filledCounts", "halted", "names"], ',"halted":12}']);
    expect(open(fs).recovered).toMatchObject({ from: snapshotName(12), replayed: 0, skippedSnapshots: [] });
    ex.submit(resume);
    expect([inSnapshot(), Object.keys(JSON.parse(canonicalState(ex.current())) as object)]).toEqual(usual);
  });
});
