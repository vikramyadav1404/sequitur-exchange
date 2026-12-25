// What the page says about the timer for whoever is gone (D94).

import { describe, expect, it } from "vitest";
import { Absent, isTime } from "../../src/server/absent.js";
import type { ParticipantId } from "../../src/domain/types.js";
import { AWAY_S, awayText, wasForAbsence } from "../../web/src/exchange/away.js";

describe("the timer on the page", () => {
  it("offers a time that the server takes and that two of its questions fit into, and says which one is on", () => {
    expect([isTime(AWAY_S), AWAY_S > 2 * 25]).toEqual([true, true]);
    expect(awayText(0)).toBe("Cancel all my orders if this page is closed or loses its connection for 60 seconds");
    expect(awayText(20)).toBe("If nothing is heard from me for 20 seconds, all my orders are cancelled"); // a program of his may have chosen it
  });

  it("knows the command that the server has sent for somebody who was gone, by its ref", async () => {
    const time = { ms: 0 };
    const sent: { command: { type: string }; ref: string }[] = [];
    const absent = new Absent({ timers: () => new Map([["Asha" as ParticipantId, 10]]), canCancelNow: () => true }, { now: () => time.ms });
    for (; sent.length === 0; time.ms += 1_000) absent.tick(true, async (_, body) => (sent.push({ command: body as { type: string }, ref: (body as { ref: string }).ref }), { ok: true, value: 1 }));
    expect(sent.map(wasForAbsence)).toEqual([true]);
    const [own, other] = [{ command: { type: "CancelAll" } }, { command: { type: "Halt" }, ref: "disconnected-1" }];
    expect([own, { ...own, ref: "mine" }, other].map(wasForAbsence)).toEqual([false, false, false]);
  });
});
