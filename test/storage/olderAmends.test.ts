// A market that the version before D87 has run. Its amends say what should be left of an order, and nothing about that may change.
// test/fixtures/market-before-d87 was made by that version: nine events of three traders and a snapshot after the sixth. The answers and
// the hashes below are what that version said.

import { describe, expect, it } from "vitest";
import { initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { parseLog } from "../../src/log/eventLog.js";
import { stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME } from "../../src/storage/recovery.js";
import { snapshotName } from "../../src/storage/snapshot.js";
import { amendWhole, marketSell, sell } from "../support/builders.js";
import { readText } from "../support/text.js";

const DIR = "data";
const FIXTURE = "test/fixtures/market-before-d87";
const SNAPSHOT = snapshotName(6);
const AFTER = [
  "242347f046296257279f6396e6b40d069dcc25d58ca6181ac39ca96a02ba0764", // alice buys 10
  "a7f843a8bff4303a04db0b260d74218bf8c22f030073f1c34b2a218b16c5891b", // 4 of them are filled
  "21606c5f25eb7cb0cf69920597955989dfbe763f898a6c42f26daa094ea1953d",
  "767be9e26a8927edb9f9b68a26a0e583e0f4870212ec973fcd1c695e9333d1ab", // 5 should be left
  "d5004e8195caa9e7852afa7c22ca86a43289805bba1f5b6b88c016380a12e2f0", // 3 more are filled
  "c3d5eed2023b018254768787bc71310765df6964947e39b563f35435805d5127", // 8 should be left
  "3e12a3fd82c8ca7c198e40f4675f4bfbd4f2e8c854f64a593486e6623aaff60d",
  "666fc3900b203c8f8e144f17291ebe3582990e0154bd2272b0594e29a2eb677d", // 7 should be left, at another price
  "1a45e7e84b3281c4983c04019ae34d1f7e30c5a6d004cf935e2672a95f3a6048",
];

/** The files of that market, or only its log. */
function oldMarket(names: readonly string[] = [LOG_NAME, SNAPSHOT]): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  for (const name of names) {
    fs.create(`${DIR}/${name}`);
    fs.append(`${DIR}/${name}`, readText(`${FIXTURE}/${name}`));
  }
  return fs;
}
const open = (fs: MemoryFileSystem) => DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "per-event" }, snapshotEvery: 100 });

describe("a market from before amends named the whole order (D87)", () => {
  it("gives the answers and the state hashes that the older version gave, after every event", () => {
    const events = parseLog(readText(`${FIXTURE}/${LOG_NAME}`));
    if (!events.ok) throw new Error(events.error.join("\n"));
    let state: EngineState = initialState();
    const amended = events.value.flatMap((e) => {
      const r = stepInPlace(state, e);
      state = r.state;
      expect(stateHash(state), `after event ${e.seq}`).toBe(AFTER[e.seq - 1]);
      return r.outputs.filter((o) => o.type === "Amended" || o.type === "Cancelled" || o.type === "Rejected");
    });
    expect(state.lastSeq).toBe(AFTER.length);
    expect(amended).toEqual([
      { type: "Amended", orderId: 1, side: "Buy", price: 100, qty: 5 },
      { type: "Amended", orderId: 1, side: "Buy", price: 100, qty: 8 },
      { type: "Amended", orderId: 1, side: "Buy", price: 101, qty: 7 },
    ]);
  });

  it("opens from its own snapshot, with every byte as it was, and goes on: from now on she says how large the whole order is", () => {
    for (const names of [[LOG_NAME, SNAPSHOT], [LOG_NAME]]) {
      const fs = oldMarket(names);
      const ex = open(fs);
      expect(ex.recovered.from).toBe(names.length === 2 ? SNAPSHOT : "empty");
      expect(ex.recovered.skippedSnapshots).toEqual([]);
      expect(stateHash(ex.current())).toBe(AFTER.at(-1));
      for (const name of names) expect(fs.read(`${DIR}/${name}`)).toBe(readText(`${FIXTURE}/${name}`));

      // She wanted 10 and has asked for more again and again without knowing it: 8 are filled, and 7 are open.
      expect(ex.submit(amendWhole(1, 10)).outputs).toEqual([{ type: "Amended", orderId: 1, side: "Buy", price: 101, qty: 2, filled: 8 }]);
      expect(ex.submit(marketSell(7, 5, "bob")).outputs).toEqual([
        { type: "Accepted", orderId: 7 },
        { type: "Fill", makerId: 1, takerId: 7, price: 101, qty: 2 },
        { type: "Cancelled", orderId: 7, remainingQty: 3 },
      ]);
      const hash = stateHash(ex.current());
      expect(stateHash(open(fs).current())).toBe(hash);
      expect(open(fs).submit(sell(8, 120, 1, "bob")).outputs).toEqual([{ type: "Accepted", orderId: 8 }]);
    }
  });

  it("gets snapshots of the form that the older version knows, until an amend names a whole order", () => {
    const fs = oldMarket();
    const ex = DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "per-event" }, snapshotEvery: 100, largeSnapshots: 1 });
    const fieldsAt = (seq: number) => Object.keys(JSON.parse((fs.read(`${DIR}/${snapshotName(seq)}`) as string).split("\n")[0] as string) as object);
    ex.snapshot();
    expect(fieldsAt(9)).toEqual(["v", "lastSeq", "hash", "log", "risk", "phase", "names"]);
    ex.submit(amendWhole(1, 10));
    ex.snapshot();
    expect(fieldsAt(10)).toEqual(["v", "lastSeq", "hash", "log", "risk", "phase", "filledCounts", "names"]);
    expect(open(fs).recovered).toMatchObject({ from: snapshotName(10), replayed: 0, skippedSnapshots: [] });
  });
});
