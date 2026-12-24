// Many who come at the same moment (D82): everybody who waits is told how many there are, but not once for each of them.

import { describe, expect, it } from "vitest";
import { TELLS_AT_ONCE } from "../../src/server/market.js";
import { join, openMarket } from "../support/server.js";

describe("newcomers", () => {
  it("are told of at once if they are few, and together if they are many", async () => {
    const m = openMarket();
    const names = Array.from({ length: 300 }, (_, i) => join(m, `T${i}`).who);
    let answers = 0;
    let running = true;
    const waiting = async (): Promise<void> => {
      while (running) {
        await m.news(m.last(), new AbortController().signal);
        answers++;
      }
    };
    const all = Array.from({ length: 100 }, waiting);
    m.see(names[0] as never);
    expect(m.online()).toBe(1);
    m.see(names[1] as never);
    expect(m.online()).toBe(2); // one after the other: nobody has to wait for that
    for (const who of names) {
      m.see(who);
      await Promise.resolve();
    }
    expect(m.online()).toBeGreaterThanOrEqual(TELLS_AT_ONCE);
    expect(m.online()).toBeLessThan(300);
    await expect.poll(() => m.online(), { timeout: 3_000 }).toBe(300);
    expect(answers).toBeLessThanOrEqual(100 * (TELLS_AT_ONCE + 3)); // and not 100 x 300
    running = false;
    m.close();
    await Promise.all(all);
  });
});
