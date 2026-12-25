// The text that both engines print for a log (D54). The OCaml side is ocaml/core/canonical.ml.

import { describe, expect, it } from "vitest";
import { canonicalOutput, canonicalReplay } from "../../src/replay/canonical.js";
import { plainLog } from "../../src/sim/crossCheck.js";
import { RejectReason, type OrderId, type Output, type Price, type Qty, type SeqNo } from "../../src/domain/types.js";
import { amendWhole, buy, cancel, cancelAll, cancelEverybody, disable, enable, halt, resume, sell } from "../support/builders.js";

const [id, px, lots, seq] = [(n: number) => n as OrderId, (n: number) => n as Price, (n: number) => n as Qty, (n: number) => n as SeqNo];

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

  it("an amend that names the whole order says what was filled before it, one that ends its order says that, and then the state has it, too (D87)", () => {
    const outputs: Output[] = [
      { filled: 0, qty: lots(4), price: px(3), side: "Buy", orderId: id(1), type: "Amended" },
      { filled: 6, qty: lots(4), price: px(3), side: "Buy", orderId: id(1), type: "Amended" },
      { byAmend: true, remainingQty: lots(2), orderId: id(1), type: "Cancelled" },
    ];
    expect(outputs.map((o) => JSON.stringify(canonicalOutput(o))).join("\n")).toMatchInlineSnapshot(`
      "{"type":"Amended","orderId":1,"side":"Buy","price":3,"qty":4,"filled":0}
      {"type":"Amended","orderId":1,"side":"Buy","price":3,"qty":4,"filled":6}
      {"type":"Cancelled","orderId":1,"remainingQty":2,"byAmend":true}"
    `);
    const log = plainLog([buy(1, 100, 10), sell(2, 100, 4), buy(3, 99, 5), amendWhole(1, 8), amendWhole(1, 4)]);
    expect(canonicalReplay(log.split("\n").slice(0, 4).join("\n") + "\n", 4)).toMatchInlineSnapshot(`
      "{"seq":1,"outputs":[{"type":"Accepted","orderId":1}]}
      {"seq":2,"outputs":[{"type":"Accepted","orderId":2},{"type":"Fill","makerId":1,"takerId":2,"price":100,"qty":4}]}
      {"seq":3,"outputs":[{"type":"Accepted","orderId":3}]}
      {"seq":4,"outputs":[{"type":"Amended","orderId":1,"side":"Buy","price":100,"qty":4,"filled":4}]}
      {"seq":4,"stateHash":"1e5d44a499463dedb743ff2ad32ce7f430fb66d7fbf9aa7a68ea1b808c552269"}
      {"lastSeq":4,"bids":[[100,[[1,4,"P1"]]],[99,[[3,5,"P1"]]]],"asks":[],"usedIds":[1,2,3],"risk":{"config":[null,null,null,[]],"positions":[["P1",4],["P2",-4]],"lastTradePrice":100},"phase":["Continuous"],"filled":[[1,4]]}
      {"events":4,"validBytes":510,"stateHash":"1e5d44a499463dedb743ff2ad32ce7f430fb66d7fbf9aa7a68ea1b808c552269"}
      "
    `);
    expect(canonicalReplay(log, 5)).toMatchInlineSnapshot(`
      "{"seq":1,"outputs":[{"type":"Accepted","orderId":1}]}
      {"seq":2,"outputs":[{"type":"Accepted","orderId":2},{"type":"Fill","makerId":1,"takerId":2,"price":100,"qty":4}]}
      {"seq":3,"outputs":[{"type":"Accepted","orderId":3}]}
      {"seq":4,"outputs":[{"type":"Amended","orderId":1,"side":"Buy","price":100,"qty":4,"filled":4}]}
      {"seq":5,"outputs":[{"type":"Cancelled","orderId":1,"remainingQty":4,"byAmend":true}]}
      {"seq":5,"stateHash":"53e16004fc3ac75ad68724cb574d612a3249ab0e74f802618e4722dac4549e61"}
      {"lastSeq":5,"bids":[[99,[[3,5,"P1"]]]],"asks":[],"usedIds":[1,2,3],"risk":{"config":[null,null,null,[]],"positions":[["P1",4],["P2",-4]],"lastTradePrice":100},"phase":["Continuous"],"filled":[]}
      {"events":5,"validBytes":608,"stateHash":"53e16004fc3ac75ad68724cb574d612a3249ab0e74f802618e4722dac4549e61"}
      "
    `);
  });

  it("the state says who is disabled, by name and since when, and only as long as somebody is (D92)", () => {
    expect([{ since: seq(7), type: "Disabled" }, { since: null, type: "Enabled" }].map((o) => JSON.stringify(canonicalOutput(o as Output)))).toEqual(['{"type":"Disabled","since":7}', '{"type":"Enabled","since":null}']);
    const log = plainLog([buy(1, 100, 1), halt, disable("P2"), disable("P1"), disable("P2"), enable("P1"), enable("P2")]);
    const end = (n: number) => /"phase":.*$/m.exec(canonicalReplay(`${log.split("\n").slice(0, n).join("\n")}\n`, 9))?.[0];
    expect([2, 3, 5, 6, 7].map(end)).toEqual(['', ',"disabled":[["P2",3]]', ',"disabled":[["P1",4],["P2",3]]', ',"disabled":[["P2",3]]', ''].map((text) => `"phase":["Continuous"],"halted":2${text}}`));
  });

  it("a halt, its end and a mass cancel have answers of their own, and the state says that the market is halted only as long as it is (D88)", () => {
    const outputs: Output[] = [
      { since: seq(7), type: "Halted" },
      { since: seq(7), type: "Resumed" },
      { since: null, type: "Resumed" },
      { orders: 3, type: "AllCancelled" },
      { reason: RejectReason.WrongPhase, type: "CancelAllRejected" },
      { halted: true, to: "Closed", from: "AuctionInput", type: "PhaseChangeRejected" },
    ];
    expect(outputs.map((o) => JSON.stringify(canonicalOutput(o))).join("\n")).toMatchInlineSnapshot(`
      "{"type":"Halted","since":7}
      {"type":"Resumed","since":7}
      {"type":"Resumed","since":null}
      {"type":"AllCancelled","orders":3}
      {"type":"CancelAllRejected","reason":"wrong phase"}
      {"type":"PhaseChangeRejected","from":"AuctionInput","to":"Closed","halted":true}"
    `);
    const log = plainLog([buy(1, 100, 10), sell(2, 101, 4), halt, cancelAll("P1"), resume, cancelEverybody]);
    const upTo = (n: number) => canonicalReplay(`${log.split("\n").slice(0, n).join("\n")}\n`, 9);
    expect(upTo(4)).toMatchInlineSnapshot(`
      "{"seq":1,"outputs":[{"type":"Accepted","orderId":1}]}
      {"seq":2,"outputs":[{"type":"Accepted","orderId":2}]}
      {"seq":3,"outputs":[{"type":"Halted","since":3}]}
      {"seq":4,"outputs":[{"type":"Cancelled","orderId":1,"remainingQty":10},{"type":"AllCancelled","orders":1}]}
      {"lastSeq":4,"bids":[],"asks":[[101,[[2,4,"P2"]]]],"usedIds":[1,2],"risk":{"config":[null,null,null,[]],"positions":[],"lastTradePrice":null},"phase":["Continuous"],"halted":3}
      {"events":4,"validBytes":438,"stateHash":"1a65243e04b966be569c32a516fb6623b2c36eaa30bfc7911dde89dc38e09c6d"}
      "
    `);
    expect(upTo(6)).toMatchInlineSnapshot(`
      "{"seq":1,"outputs":[{"type":"Accepted","orderId":1}]}
      {"seq":2,"outputs":[{"type":"Accepted","orderId":2}]}
      {"seq":3,"outputs":[{"type":"Halted","since":3}]}
      {"seq":4,"outputs":[{"type":"Cancelled","orderId":1,"remainingQty":10},{"type":"AllCancelled","orders":1}]}
      {"seq":5,"outputs":[{"type":"Resumed","since":3}]}
      {"seq":6,"outputs":[{"type":"Cancelled","orderId":2,"remainingQty":4},{"type":"AllCancelled","orders":1}]}
      {"lastSeq":6,"bids":[],"asks":[],"usedIds":[1,2],"risk":{"config":[null,null,null,[]],"positions":[],"lastTradePrice":null},"phase":["Continuous"]}
      {"events":6,"validBytes":605,"stateHash":"a039e5861bab0120d855c9dfab3c352b35d9ca526d1c6715527eb36ffadf22b8"}
      "
    `);
  });
});
