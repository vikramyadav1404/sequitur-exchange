// Property tests: the real book against the naive reference book, plus invariants.
// Run more cases with: PROP_RUNS=5000 npm run test:prop

import { describe, expect, it } from "vitest";
import { OrderBook } from "../../src/book/orderBook.js";
import { ReferenceBook } from "../../src/reference/referenceBook.js";
import { renderBook } from "../../src/book/render.js";
import { checkCommands, commandsArb, showCommand } from "../gen/commands.js";
import { Ledger } from "../support/invariants.js";

describe("real book vs reference book (differential)", () => {
  it("gives identical outputs and snapshots after every command", () => {
    checkCommands(commandsArb(), (cmds) => {
      const real = new OrderBook();
      const ref = new ReferenceBook();
      cmds.forEach((cmd, i) => {
        const a = real.apply(cmd);
        const b = ref.apply(cmd);
        if (JSON.stringify(a) !== JSON.stringify(b)) {
          throw new Error(`outputs differ at step ${i + 1}: ${showCommand(cmd)}\nreal:      ${JSON.stringify(a)}\nreference: ${JSON.stringify(b)}`);
        }
        const sa = real.snapshot();
        const sb = ref.snapshot();
        if (JSON.stringify(sa) !== JSON.stringify(sb)) {
          throw new Error(`snapshots differ at step ${i + 1}: ${showCommand(cmd)}\nreal:\n${renderBook(sa)}\nreference:\n${renderBook(sb)}`);
        }
      });
    });
  });
});

describe("real book invariants", () => {
  it("hold after every command", () => {
    checkCommands(commandsArb(), (cmds) => {
      const book = new OrderBook();
      const ledger = new Ledger();
      cmds.forEach((cmd, i) => {
        const before = book.snapshot();
        const outputs = book.apply(cmd);
        ledger.record(cmd, outputs);
        const problems = [...ledger.checkStep(cmd, outputs, before, book.snapshot()), ...ledger.check(book)];
        if (problems.length > 0) {
          throw new Error(`invariant broken at step ${i + 1}: ${showCommand(cmd)}\n${problems.join("\n")}\n${renderBook(book.snapshot())}`);
        }
      });
    });
  });

  it("clone() is a deep, independent copy", () => {
    checkCommands(commandsArb(), (cmds) => {
      const half = Math.floor(cmds.length / 2);
      const a = new OrderBook();
      cmds.slice(0, half).forEach((c) => a.apply(c));
      const b = a.clone();
      expect(b.snapshot()).toEqual(a.snapshot());
      // Driving both with the rest of the commands must give the same results...
      for (const c of cmds.slice(half)) expect(b.apply(c)).toEqual(a.apply(c));
      // ...and changing the clone must not touch the original.
      const before = JSON.stringify(a.snapshot());
      const c2 = b.clone();
      for (const c of cmds) c2.apply(c);
      expect(JSON.stringify(a.snapshot())).toBe(before);
    });
  });
});
