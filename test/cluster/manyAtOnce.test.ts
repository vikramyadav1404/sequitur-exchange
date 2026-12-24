// Old events that a machine gets from another one (D86): many of them are one write and one fsync, and the market is the same as one by one.

import { expect, it } from "vitest";
import { MarketLedger } from "../../src/cluster/marketLedger.js";
import { stateHash } from "../../src/replay/replay.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import { ManualClock } from "../support/server.js";
import { buy, join, openMarket, sell } from "../support/server.js";

class Counting extends MemoryFileSystem {
  fsyncs = 0;
  override fsync(path: string): void {
    if (path.endsWith("log.ndjson")) this.fsyncs++;
    super.fsync(path);
  }
}

it("many events at once are one fsync, and give the same market, files and hashes as one after the other", () => {
  const clock = new ManualClock();
  const source = openMarket(new MemoryFileSystem(), clock);
  const { who } = join(source, "Asha");
  const { who: other } = join(source, "Ravi");
  for (let k = 0; k < 400; k++) {
    clock.ms += 1_000;
    source.submit(k % 3 ? who : other, k % 2 ? buy(99 + (k % 3), 2, { ref: `r${k}` }) : sell(99 + (k % 4), 1));
  }
  const lines = source.linesOf(1, 1_000);
  const open = (fs: Counting) => MarketLedger.open({ fs, dir: "m", clock, makeKey: () => "key", snapshotEvery: 150 });
  const [a, b] = [new Counting(), new Counting()];
  const [one, many] = [open(a), open(b)];
  const none = a.fsyncs;
  lines.forEach((l) => one.apply(l));
  expect(a.fsyncs - none).toBe(lines.length);
  expect(() => one.apply("no event")).toThrow("a committed event can't be read");
  expect(() => one.apply(lines[0] as string)).toThrow(`event 1 can't come after event ${lines.length}`);
  expect(() => one.applyAll(["no event"])).toThrow("a committed event can't be read");
  const before = b.fsyncs;
  many.applyAll(lines.slice(0, 140));
  expect(b.fsyncs - before).toBe(1);
  b.crash();
  const again = open(b);
  expect(again.last()).toBe(140);
  again.applyAll(lines.slice(140));
  expect(b.read("m/log.ndjson")).toBe(a.read("m/log.ndjson"));
  expect(b.list("m").filter((f) => f.startsWith("snap"))).toEqual(a.list("m").filter((f) => f.startsWith("snap")));
  expect(stateHash(again.market.stateNow())).toBe(stateHash(one.market.stateNow()));
  expect(again.check()).toEqual(one.check());
  // Its refs and names are known as well.
  expect(again.market.submit(who, buy(100, 2, { ref: "r1" }))).toEqual(one.market.submit(who, buy(100, 2, { ref: "r1" })));
});
