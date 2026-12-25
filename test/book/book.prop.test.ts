// Property tests: the real book against the naive reference book, plus invariants.
// Run more cases with: PROP_RUNS=5000 npm run test:prop

import { describe, expect, it } from "vitest";
import { OrderBook } from "../../src/book/orderBook.js";
import { ReferenceBook } from "../../src/reference/referenceBook.js";
import { renderBook } from "../../src/book/render.js";
import { checkCommands, commandsArb, showCommand } from "../gen/commands.js";
import { Ledger } from "../support/invariants.js";
import { amend, amendWhole, buy, sell, withStp } from "../support/builders.js";
import type { Command } from "../../src/domain/types.js";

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
        const [fa, fb] = [real.filledList(), ref.filledList()].map((list) => JSON.stringify([...list].sort(([x], [y]) => x - y)));
        if (fa !== fb) throw new Error(`what the orders have filled differs at step ${i + 1}: ${showCommand(cmd)}\nreal:      ${fa}\nreference: ${fb}`);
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
        ledger.record(cmd, outputs, before);
        const problems = [...ledger.checkStep(cmd, outputs, before, book.snapshot()), ...ledger.check(book)];
        if (problems.length > 0) {
          throw new Error(`invariant broken at step ${i + 1}: ${showCommand(cmd)}\n${problems.join("\n")}\n${renderBook(book.snapshot())}`);
        }
      });
    });
  });

  it("hold on fixed amend and self-match sequences (deterministic, so rare cases are always checked)", () => {
    const sequences: Command[][] = [
      [sell(1, 100, 2, "alice"), sell(2, 100, 5, "bob"), buy(3, 100, 3, "alice")], // STP cancels a maker; its level keeps a partly filled order
      [sell(1, 100, 5, "alice"), sell(2, 100, 1, "bob"), withStp(buy(3, 100, 2, "alice"), "DecrementAndCancel")], // maker reduced in place
      [sell(1, 100, 2, "alice"), sell(2, 100, 3, "bob"), withStp(buy(3, 101, 5, "alice"), "DecrementAndCancel")], // taker reduced
      [buy(1, 100, 5), buy(2, 100, 5), amend(1, { qty: 2 }), amend(2, { qty: 9 }), amend(1, { price: 101 })], // amend in place and to the tail
      [sell(1, 101, 2), buy(2, 99, 5), amend(2, { price: 101 })], // amend that trades, then rests as PartiallyFilled
      [buy(1, 100, 10), sell(2, 100, 4), amendWhole(1, 8), sell(3, 101, 2), amendWhole(1, 9, 101), sell(4, 101, 9)], // the whole order, before and after it trades as a taker
      [buy(1, 100, 10), sell(2, 100, 4), buy(3, 100, 1), amendWhole(1, 4), sell(5, 100, 9)], // an amend that ends its order
    ];
    for (const cmds of sequences) {
      const book = new OrderBook();
      const ledger = new Ledger();
      cmds.forEach((cmd, i) => {
        const before = book.snapshot();
        const outputs = book.apply(cmd);
        ledger.record(cmd, outputs, before);
        const problems = [...ledger.checkStep(cmd, outputs, before, book.snapshot()), ...ledger.check(book)];
        if (problems.length > 0) throw new Error(`step ${i + 1}: ${showCommand(cmd)}\n${problems.join("\n")}`);
      });
    }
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
