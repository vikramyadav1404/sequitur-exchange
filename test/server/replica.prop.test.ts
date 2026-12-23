// Every client has the server's market (D58): whatever several traders send, however often a client asks, whatever it gets
// twice, and also if the server loses its power in between.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Market } from "../../src/server/market.js";
import type { LogReply } from "../../src/server/protocol.js";
import { Replica } from "../../src/server/replica.js";
import { stateHash } from "../../src/replay/replay.js";
import { MemoryFileSystem } from "../../src/storage/fs.js";
import type { Command, ParticipantId } from "../../src/domain/types.js";
import { commandsArb } from "../gen/commands.js";
import { join, ManualClock, openMarket } from "../support/server.js";

const runs = Number(process.env["PROP_RUNS"] ?? 100);

/** The command as its trader would send it. `ids` maps the order ids of the generator to the ones of the server. */
function bodyOf(c: Command, ids: Map<number, number>): object {
  if (c.type === "Cancel" || c.type === "Amend") return { ...c, orderId: ids.get(c.orderId) ?? 0 };
  const { orderId: _id, participant: _who, ...rest } = c;
  return rest;
}

/** Ask once, as a client does: everything new, at most `atMost` events of it. */
function ask(m: Market, copy: Replica, atMost = Infinity): LogReply {
  const r = m.read(copy.position());
  if (r === undefined) throw new Error("the server does not know the client's last event");
  const lines = r.lines.slice(0, atMost);
  const { check, ...rest } = r;
  const seq = copy.position().after + lines.length;
  return { ...rest, lines, ...(check !== undefined && check.seq <= seq ? { check } : {}) };
}

describe("clients of the shared market (property)", () => {
  it("all of them end with the server's state, whatever they ask for and when", () => {
    const step = fc.record({ client: fc.nat(2), atMost: fc.integer({ min: 0, max: 6 }), twice: fc.boolean(), powerCut: fc.integer({ min: 0, max: 19 }) });
    fc.assert(
      fc.property(commandsArb({}, 60), fc.array(step, { maxLength: 60, size: "max" }), (commands, steps) => {
        const fs = new MemoryFileSystem();
        const clock = new ManualClock();
        let market = openMarket(fs, clock);
        const nobody = join(market, "Nobody").who;
        const traders = new Map<string, ParticipantId>();
        const ids = new Map<number, number>();
        const owner = new Map<number, ParticipantId>();
        const copies = [new Replica(), new Replica(), new Replica()];
        commands.forEach((c, i) => {
          clock.ms += 1_000; // slow enough for the limit
          const name = "participant" in c ? c.participant : undefined;
          if (name !== undefined && !traders.has(name)) traders.set(name, join(market, name).who);
          const who = name ?? owner.get((c as { orderId: number }).orderId) ?? nobody;
          const before = market.last();
          const r = market.submit(who, bodyOf(c, ids));
          if (r.ok && name !== undefined) {
            const line = JSON.parse((market.read({ after: 0, crc: "" }) as LogReply).lines.at(-1) as string) as { command: { orderId: number } };
            if (!ids.has(c.orderId)) ids.set(c.orderId, line.command.orderId);
            owner.set(c.orderId, who);
          }
          expect(market.last()).toBe(r.ok ? before + 1 : before);
          const s = steps[i];
          if (s === undefined) return;
          if (s.powerCut === 0) {
            fs.crash(() => 0); // nothing that was not fsynced survives; every event was
            market = openMarket(fs, clock);
          }
          const copy = copies[s.client] as Replica;
          const reply = ask(market, copy, s.atMost);
          expect(copy.absorb(reply)).toEqual({ ok: true, value: undefined });
          if (s.twice) expect(copy.absorb(reply)).toEqual({ ok: true, value: undefined });
        });
        const late = new Replica(); // comes after everything
        for (const copy of [...copies, late]) {
          expect(copy.absorb(ask(market, copy))).toEqual({ ok: true, value: undefined });
          expect(copy.position().after).toBe(market.last());
        }
        expect(late.checked()).toBe(market.last()); // compared with the server's own hash
        for (const copy of copies) expect(stateHash(copy.current())).toBe(stateHash(late.current()));
      }),
      { numRuns: runs },
    );
  });

  it("a client notices an event that is missing, changed or from somewhere else", () => {
    fc.assert(
      fc.property(commandsArb({}, 30), fc.nat(), fc.nat(), fc.constantFrom("drop", "change", "swap"), (commands, a, b, damage) => {
        const clock = new ManualClock();
        const m = openMarket(undefined, clock);
        const { who } = join(m, "Asha");
        const ids = new Map<number, number>();
        for (const c of commands) {
          clock.ms += 1_000;
          m.submit(who, bodyOf(c, ids));
        }
        const good = m.read({ after: 0, crc: "" }) as LogReply;
        fc.pre(good.lines.length >= 3);
        const at = a % (good.lines.length - 1);
        const lines = [...good.lines];
        if (damage === "drop") lines.splice(at, 1);
        if (damage === "swap") lines.splice(at, 2, lines[at + 1] as string, lines[at] as string);
        if (damage === "change") {
          const line = lines[at] as string;
          const i = b % line.length;
          lines[at] = line.slice(0, i) + (line[i] === "7" ? "8" : "7") + line.slice(i + 1);
        }
        const copy = new Replica();
        const r = copy.absorb({ ...good, lines });
        const problem = damage === "change" ? /^the server sent an event that can't be read: ./ : new RegExp(`^event ${at + 1} is missing$`);
        expect(r).toEqual({ ok: false, error: expect.stringMatching(problem) });
        expect(copy.position().after).toBe(at); // everything before it was fine
      }),
      { numRuns: runs },
    );
  });

  it("a client notices that its state is not the server's", () => {
    const m = openMarket();
    const good = m.read({ after: 0, crc: "" }) as LogReply;
    const copy = new Replica();
    expect(copy.absorb({ ...good, check: { seq: 1 as never, stateHash: "0".repeat(64) } })).toEqual({ ok: false, error: "this copy differs from the server after event 1" });
    expect(copy.checked()).toBe(0);
  });
});
