// A market that the version before D92 has run: trades, a halt and mass cancels. Nothing about it may change because traders can be disabled now.
// test/fixtures/market-before-d92 was made by that version: eleven events of three traders and a snapshot in the middle of the halt. The answers
// and the hashes below are what that version said.

import { describe, expect, it } from "vitest";
import { initialState, stepInPlace, type EngineState } from "../../src/engine/engine.js";
import { DurableExchange } from "../../src/exchange/durableExchange.js";
import { parseLog } from "../../src/log/eventLog.js";
import { canonicalState, stateHash } from "../../src/replay/replay.js";
import { FakeClock } from "../../src/sequencer/sequencer.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { LOG_NAME } from "../../src/storage/recovery.js";
import { snapshotName } from "../../src/storage/snapshot.js";
import { buy, disable, enable } from "../support/builders.js";
import { readText } from "../support/text.js";

const DIR = "data";
const FIXTURE = "test/fixtures/market-before-d92";
const SNAPSHOT = snapshotName(8);
const SAID: readonly (readonly [hash: string, outputs: string])[] = [
  ["242347f046296257279f6396e6b40d069dcc25d58ca6181ac39ca96a02ba0764", '[{"type":"Accepted","orderId":1}]'],
  ["a7f843a8bff4303a04db0b260d74218bf8c22f030073f1c34b2a218b16c5891b", '[{"type":"Accepted","orderId":2},{"type":"Fill","makerId":1,"takerId":2,"price":100,"qty":4}]'],
  ["280a8698fac2f9979172a8e2d12d88a89c656eb8771b26e208279e0fc8df950f", '[{"type":"Amended","orderId":1,"side":"Buy","price":100,"qty":4,"filled":4}]'],
  ["6774aa7e41b2770ba4935af2c786ae7717bc7eea9570ab2e206206db5a5f8d87", '[{"type":"Accepted","orderId":3}]'],
  ["42290d840bff12aa892be9463668efaf76a7a8f38ebf60258343ba9aabf2dda7", '[{"type":"Halted","since":5}]'],
  ["2815c41cc441645ebf495cfe7ab4b3ef06db4bd971ca86cc9f6450260480fb42", '[{"type":"Rejected","orderId":4,"reason":"market halted"}]'],
  ["c1ce16f89c27555670503b1f881f97ed789dff6f8e46f9241c62bbd5e5305f9e", '[{"type":"Cancelled","orderId":1,"remainingQty":4},{"type":"AllCancelled","orders":1}]'],
  ["c45b494e373ba8f510a9c615e3159c90b503948fa6ab88bcace06a9a44326132", '[{"type":"Cancelled","orderId":3,"remainingQty":5},{"type":"AllCancelled","orders":1}]'],
  ["bd0fabfc3b7e6b5afbc2f26b9fffe6b171dfb3c48aa1569aaf934a43e32735fd", '[{"type":"Resumed","since":5}]'],
  ["f83f4a6e3ed61d09a755a6968d699d482ae12abbdd86d7bfacca54564cc98d06", '[{"type":"Accepted","orderId":4}]'],
  ["bd159a05bca8b169bac4134d84730caf615bcd8f7255bcabbea5c35cceede122", '[{"type":"Accepted","orderId":5},{"type":"Fill","makerId":4,"takerId":5,"price":101,"qty":2}]'],
];

function oldMarket(names: readonly string[]): MemoryFileSystem {
  const fs = new MemoryFileSystem();
  for (const name of names) {
    fs.create(`${DIR}/${name}`);
    fs.append(`${DIR}/${name}`, readText(`${FIXTURE}/${name}`));
  }
  return fs;
}
const open = (fs: MemoryFileSystem) => DurableExchange.open(fs, DIR, new FakeClock(), { durability: { kind: "per-event" }, snapshotEvery: 100 });

describe("a market from before traders could be disabled (D92)", () => {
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

  it("opens from its own snapshot, with every byte as it was; from now on a trader can be disabled, and is enabled again after a restart", () => {
    for (const names of [[LOG_NAME, SNAPSHOT], [LOG_NAME]]) {
      const fs = oldMarket(names);
      const old = fs.read(`${DIR}/${LOG_NAME}`) as string;
      const ex = open(fs);
      expect(ex.recovered).toMatchObject({ from: names.length === 2 ? SNAPSHOT : "empty", skippedSnapshots: [] });
      expect(stateHash(ex.current())).toBe(SAID.at(-1)?.[0]);
      expect(ex.submit(disable("carol")).outputs).toEqual([{ type: "Disabled", since: 12 }, { type: "Cancelled", orderId: 4, remainingQty: 1 }, { type: "AllCancelled", orders: 1 }]);
      ex.snapshot();
      const again = open(fs);
      expect(again.recovered).toMatchObject({ from: snapshotName(12), replayed: 0 });
      expect(canonicalState(again.current())).toBe(canonicalState(ex.current()));
      expect(again.submit(buy(6, 100, 1, "carol")).outputs).toEqual([{ type: "Rejected", orderId: 6, reason: "trader disabled" }]);
      expect(again.submit(enable("carol")).outputs).toEqual([{ type: "Enabled", since: 12 }]);
      expect(again.submit(buy(6, 100, 1, "carol")).outputs).toEqual([{ type: "Accepted", orderId: 6 }]);
      expect((fs.read(`${DIR}/${LOG_NAME}`) as string).startsWith(old)).toBe(true);
    }
  });
});
