// The parts that keep one client from taking everything (D76), without any HTTP.

import { describe, expect, it } from "vitest";
import { Budgets, clientOf, Places, Queue } from "../../src/server/limits.js";
import { ManualClock } from "../support/server.js";

describe("a budget", () => {
  it("allows a burst, and then as much as time brings back, for every key on its own", () => {
    const clock = new ManualClock();
    const b = new Budgets({ burst: 3, perSecond: 2 }, () => clock.ms);
    const take = (key: string, n: number) => Array.from({ length: n }, () => b.take(key)).filter(Boolean).length;
    expect([take("a", 5), take("b", 1)]).toEqual([3, 1]);
    clock.ms += 499;
    expect(take("a", 1)).toBe(0);
    clock.ms += 1;
    expect(take("a", 2)).toBe(1);
    clock.ms += 3_600_000;
    expect([take("a", 9), take("b", 9)]).toEqual([3, 3]); // never more than the burst
    clock.ms -= 7_200_000; // somebody sets the clock back
    expect(take("a", 1)).toBe(0);
  });

  it("gives back what was taken for nothing, to the same key and never above the burst", () => {
    const clock = new ManualClock();
    const b = new Budgets({ burst: 2, perSecond: 1 }, () => clock.ms, 2);
    const left = (key: string) => Array.from({ length: 5 }, () => b.take(key)).filter(Boolean).length;
    for (let i = 0; i < 50; i++) {
      expect(b.take("a")).toBe(true);
      b.giveBack("a");
    }
    expect(left("a")).toBe(2); // as if nothing had happened 50 times
    b.giveBack("a");
    expect(left("a")).toBe(1);
    b.take("b");
    for (let i = 0; i < 9; i++) b.giveBack("b");
    expect([left("b"), left("a")]).toEqual([2, 0]);
    b.giveBack("nobody"); // has never taken anything, and there is no shared budget yet
    expect([b.size(), left("a"), left("b")]).toEqual([2, 0, 0]);
    // Two keys are all that it may remember: every other one shares a budget, and it gets back what they have taken.
    expect([b.take("c"), b.take("d"), b.take("c")]).toEqual([true, true, false]);
    b.giveBack("d");
    expect([left("e"), left("a")]).toEqual([1, 0]);
  });

  it("does not remember more keys than it may: the ones that are full again are forgotten, and further ones share one budget", () => {
    const clock = new ManualClock();
    const b = new Budgets({ burst: 2, perSecond: 1 }, () => clock.ms, 100);
    for (let i = 0; i < 100; i++) expect(b.take(`k${i}`)).toBe(true);
    expect([b.take("new 1"), b.take("new 2"), b.take("new 3")]).toEqual([true, true, false]);
    expect(b.size()).toBe(101);
    expect(b.take("k5")).toBe(true); // whoever is known keeps his own
    clock.ms += 1_999;
    expect([b.take("new 4"), b.take("new 4"), b.take("new 4"), b.take("new 5")]).toEqual([true, false, false, false]);
    clock.ms += 1;
    expect([b.take("new 6"), b.take("new 6"), b.take("new 6"), b.take("new 7")]).toEqual([true, true, false, true]); // room again: budgets of their own
    for (let i = 0; i < 100_000; i++) b.take(`x${i}`);
    expect(b.size()).toBeLessThanOrEqual(101);
  });
});

describe("places", () => {
  it("are counted for every key, and each one is given back only once", () => {
    const p = new Places(2);
    const [one, two] = [p.take("a"), p.take("a")];
    expect([p.take("a"), p.take("b") === undefined]).toEqual([undefined, false]);
    one?.();
    one?.();
    one?.();
    const three = p.take("a");
    expect([three === undefined, p.take("a")]).toEqual([false, undefined]);
    two?.();
    three?.();
    expect([p.take("a"), p.take("a"), p.take("a")].map((x) => x !== undefined)).toEqual([true, true, false]);
  });
});

describe("a queue", () => {
  const turn = () => new Promise((r) => setImmediate(() => setImmediate(r)));

  it("lets so many in at once, the others in the order they came, and no more than fit into the line", async () => {
    const q = new Queue(2, 3);
    const inside = new Map<number, () => void>();
    const refused: number[] = [];
    const enter = async (i: number) => {
      const leave = await q.enter();
      if (leave === undefined) refused.push(i);
      else inside.set(i, leave);
    };
    for (let i = 1; i <= 7; i++) void enter(i);
    await turn();
    expect([[...inside.keys()], refused]).toEqual([[1, 2], [6, 7]]);
    inside.get(1)?.();
    inside.get(1)?.(); // leaving twice does not let two in
    await turn();
    expect([...inside.keys()]).toEqual([1, 2, 3]);
    for (const i of [2, 3]) inside.get(i)?.();
    await turn();
    expect([...inside.keys()]).toEqual([1, 2, 3, 4, 5]);
    for (const i of [4, 5]) inside.get(i)?.();
    for (const i of [8, 9, 10]) void enter(i);
    await turn();
    expect([...inside.keys()].slice(5)).toEqual([8, 9]); // all places were free again
  });
});

describe("a client", () => {
  it("is an IPv4 address, or a whole IPv6 network, however the address is written", () => {
    expect(["10.0.0.7", "::ffff:10.0.0.7", "::FFFF:10.0.0.7"].map(clientOf)).toEqual(["10.0.0.7", "10.0.0.7", "10.0.0.7"]);
    expect(["::ffff:203.113.145.167", "64:ff9b:1:2:3:4:203.113.145.167", "1:2::ffff:10.0.0.7", "2001:db8::1:2:3:4:5"].map(clientOf)).toEqual(["203.113.145.167", "64:ff9b:1:2::/64", "1:2:0:0::/64", "2001:db8:0:1::/64"]);
    const same = ["2001:db8:1:2::1", "2001:db8:1:2:3:4:5:6", "2001:0db8:0001:0002::", "2001:DB8:1:2:ffff::9"];
    expect(new Set(same.map(clientOf))).toEqual(new Set(["2001:db8:1:2::/64"]));
    expect(clientOf("2001:db8:1:3::1")).not.toBe(clientOf("2001:db8:1:2::1"));
    expect(["::1", "::", "fe80::1%eth0", "2001:db8::1", "1::", "::1:2:3:4:5:6:7", "64:ff9b::1.2.3.4"].map(clientOf)).toEqual([
      "0:0:0:0::/64", "0:0:0:0::/64", "fe80:0:0:0::/64", "2001:db8:0:0::/64", "1:0:0:0::/64", "0:1:2:3::/64", "64:ff9b:0:0::/64",
    ]);
    expect(["", "nonsense", "a, b"].map(clientOf)).toEqual(["", "nonsense", "a, b"]); // from a proxy that says something else: one client each
  });
});
