// The text that both engines print for a log (D54). The OCaml side is ocaml/core/canonical.ml.

import { describe, expect, it } from "vitest";
import { canonicalOutput, canonicalReplay } from "../../src/replay/canonical.js";
import { plainLog } from "../../src/sim/crossCheck.js";
import { RejectReason, type OrderId, type Output, type Price, type Qty } from "../../src/domain/types.js";
import { buy, cancel, sell } from "../support/builders.js";

const [id, px, lots] = [(n: number) => n as OrderId, (n: number) => n as Price, (n: number) => n as Qty];

describe("canonical replay text", () => {
  it("one line per event, the hash after every n-th, the state, and how much of the log was valid", () => {
    const log = plainLog([sell(1, 100, 2), buy(2, 100, 1), cancel(9)]);
    expect(canonicalReplay(`${log}{"v":3`, 2)).toMatchInlineSnapshot(`
      "{"seq":1,"outputs":[{"type":"Accepted","orderId":1}]}
      {"seq":2,"outputs":[{"type":"Accepted","orderId":2},{"type":"Fill","makerId":1,"takerId":2,"price":100,"qty":1}]}
      {"seq":2,"stateHash":"586aab8cf2a440aa42e93cbaf95e55cb8ee313ef1c5fa23d638701e7e7297410"}
      {"seq":3,"outputs":[{"type":"Rejected","orderId":9,"reason":"unknown orderId"}]}
      {"lastSeq":3,"bids":[],"asks":[[100,[[1,1,"P2"]]]],"usedIds":[1,2],"risk":{"config":[null,null,null,[]],"positions":[["P1",1],["P2",-1]],"lastTradePrice":100},"phase":["Continuous"]}
      {"events":3,"validBytes":358,"stateHash":"6719c5d777b2a7040f4ee443125822804c0b7fa1c105b60bbe7fa635ecc1e663"}
      "
    `);
  });

  it("every output has its fields in a fixed order, whatever order the object has; flags only when they are set", () => {
    const outputs: Output[] = [
      { orderId: id(1), type: "Accepted" },
      { reason: RejectReason.WrongPhase, orderId: id(1), type: "Rejected" },
      { qty: lots(4), price: px(3), takerId: id(2), makerId: id(1), type: "Fill" },
      { auction: true, qty: lots(4), price: px(3), takerId: id(2), makerId: id(1), type: "Fill" },
      { remainingQty: lots(2), orderId: id(1), type: "Cancelled" },
      { selfMatch: true, remainingQty: lots(2), orderId: id(1), type: "Cancelled" },
      { qty: lots(4), price: px(3), side: "Sell", orderId: id(1), type: "Amended" },
      { remainingQty: lots(3), by: lots(2), orderId: id(1), type: "Reduced" },
      { phase: "Closed", type: "PhaseChanged" },
      { to: "PreOpen", from: "Continuous", type: "PhaseChangeRejected" },
      { volume: 5, price: px(3), type: "Uncrossed" },
      { volume: 0, price: null, type: "Uncrossed" },
    ];
    expect(outputs.map((o) => JSON.stringify(canonicalOutput(o))).join("\n")).toMatchInlineSnapshot(`
      "{"type":"Accepted","orderId":1}
      {"type":"Rejected","orderId":1,"reason":"wrong phase"}
      {"type":"Fill","makerId":1,"takerId":2,"price":3,"qty":4}
      {"type":"Fill","makerId":1,"takerId":2,"price":3,"qty":4,"auction":true}
      {"type":"Cancelled","orderId":1,"remainingQty":2}
      {"type":"Cancelled","orderId":1,"remainingQty":2,"selfMatch":true}
      {"type":"Amended","orderId":1,"side":"Sell","price":3,"qty":4}
      {"type":"Reduced","orderId":1,"by":2,"remainingQty":3}
      {"type":"PhaseChanged","phase":"Closed"}
      {"type":"PhaseChangeRejected","from":"Continuous","to":"PreOpen"}
      {"type":"Uncrossed","price":3,"volume":5}
      {"type":"Uncrossed","price":null,"volume":0}"
    `);
  });
});
