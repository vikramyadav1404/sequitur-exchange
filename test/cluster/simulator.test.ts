// Many short lives of a cluster, each from one seed (D86). More of them: npm run cluster:sim -- --seeds 10000

import { describe, expect, it } from "vitest";
import { explore } from "../../src/cluster/explore.js";
import type { Member } from "../../src/cluster/member.js";
import { runCluster, TROUBLES } from "../../src/cluster/simulator.js";

// Nothing but calculation, without a clock or a disk. How long it takes says something about the computer and nothing about the program: the longest search needs some
// seconds on Linux, and on a busy Windows laptop it needed more than the usual minute, although it had found what it should. So the limit is the one of the other searches.
const LONG = { timeout: 600_000 };

describe("three simulated machines", LONG, () => {
  it("keep all promises, whatever goes wrong, and in the end everything goes on (fixed seeds)", () => {
    const happened: Record<string, number> = {};
    const broken: string[] = [];
    let confirmed = 0;
    for (let seed = 1; seed <= 250; seed++) {
      const r = runCluster({ seed });
      if (r.broken !== undefined) broken.push(`seed ${seed}: ${r.broken}`);
      confirmed += r.confirmed;
      for (const [what, n] of Object.entries(r.happened)) happened[what] = (happened[what] ?? 0) + n;
    }
    expect(broken).toEqual([]);
    expect(confirmed).toBeGreaterThan(3_000);
    // Otherwise it would prove little.
    for (const what of ["old disk", "sure", "trusted", "elected", "dropped", "two think that they lead", "log taken", "joined", "stopped by its disk", "does not start", "message doubled", "message late", "leader cut off", "bad entry", "not leader any more", "halted", "all cancelled"]) {
      expect(happened[what] ?? 0, what).toBeGreaterThan(0);
    }
  });

  it("do the same for the same seed", () => {
    const story = (): string[] => {
      const lines: string[] = [];
      runCluster({ seed: 23, log: (l) => void lines.push(l) });
      return lines;
    };
    const first = story();
    expect(first.length).toBeGreaterThan(20);
    expect(story()).toEqual(first);
  });

  it("have at least one kind of trouble in every list, and none if there shall be none", () => {
    const none = Object.fromEntries(Object.keys(TROUBLES).map((k) => [k, 0]));
    const r = runCluster({ seed: 1, trouble: none });
    expect([r.broken, Object.keys(r.happened).sort()]).toEqual([undefined, ["joined", "leader", "log taken"]]);
  });
});

describe("everything that can happen within small bounds, with the real code", LONG, () => {
  const none = { orders: 1, terms: 2, burnt: 0, restarts: 0, late: 0, old: 0 };
  // The numbers are there so that nobody makes the search smaller without a sign.
  it.each([
    ["two orders and a change of the leader", { ...none, orders: 2 }, 12_752],
    ["and a restart", { ...none, restarts: 1 }, 61_018],
    ["and a machine that comes back with an old disk (D90; with an order as well: npm run cluster:sim -- --all)", { ...none, orders: 0, old: 1 }, 9_562],
  ])("%s: nothing goes wrong", (_, bounds, situations) => {
    const r = explore(bounds);
    expect(r.found).toBeUndefined();
    expect(r.situations).toBe(situations);
  });

  /** A mistake in one machine, and the shortest story that shows it. */
  const without = (change: (m: Member) => void, bounds: object) => explore({ ...none, ...bounds }, Infinity, change).found;
  type Inside = { saved: { term: number; vote?: string; joined: boolean }; save(s: object): void; journal: { last(): object }; asked: string };

  it("finds two leaders if a machine forgets for whom it has voted", () => {
    const found = without((m) => {
      const x = m as unknown as Inside & { vote(q: object): object };
      const { vote } = Object.getPrototypeOf(m) as { vote(q: object): object };
      x.vote = function (this: Inside, q: object) {
        const r = vote.call(this, q);
        this.saved = { ...this.saved, vote: undefined } as never;
        return r;
      };
    }, { late: 1 });
    expect(found?.broken).toMatch(/^term 2 has two leaders/);
  });

  it("finds two leaders if a machine trusts whatever is on its disk (D90)", () => {
    const found = without((m) => void ((m as unknown as { sure: boolean }).sure = true), { old: 1 });
    expect(found?.broken).toMatch(/^term 2 has two leaders/);
    expect(found?.story).toContainEqual(expect.stringMatching(/^the old copy takes the place of the directory/));
  });

  it("finds a lost entry if anybody gets a vote", () => {
    const found = without((m) => {
      const x = m as unknown as { vote(q: { last: object }): object };
      const { vote } = Object.getPrototypeOf(m) as typeof x;
      x.vote = function (this: Member, q) {
        return vote.call(this, { ...q, last: { i: 999, t: 999 } });
      };
    }, {});
    expect(found?.broken).toMatch(/was committed as|in quarantine/);
    expect(found?.story.length).toBeGreaterThan(3);
  });
});
