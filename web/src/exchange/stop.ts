// HALTS, MASS CANCELS AND DISABLED TRADERS ON THE PAGE (D88, D92): what the page sends, what it says about it, and whose orders there are to cancel. No browser code, so
// the tests run it as it is.

import { isNewOrder, type CancelAll, type Disable, type Enable, type EngineCommand, type Halt, type OperatorCancel, type Output, type Resume } from "../../../src/domain/types.js";
import type { EngineState } from "../../../src/engine/engine.js";

/** What is sent to a server for a command. It gives new orders their number, and it knows who sends something. */
export function bodyOf(command: EngineCommand): object {
  if (isNewOrder(command)) {
    const { orderId: _id, participant: _who, ...rest } = command;
    return rest;
  }
  if (command.type === "CancelAll") return { type: command.type };
  return command; // the participant in what an operator sends is not the one who sends it
}

/** How many open orders everybody has, also the ones that wait for the uncross of an auction: what a mass cancel is about. */
export function openCounts(state: Pick<EngineState, "book" | "phase">): [who: string, orders: number][] {
  const counts = new Map<string, number>();
  const add = (who: string) => counts.set(who, (counts.get(who) ?? 0) + 1);
  for (const side of ["Buy", "Sell"] as const) state.book.eachOrder(side, (_price, o) => add(o.participant));
  if (state.phase.kind === "ClosingAuction") for (const o of state.phase.atAuction) add(o.participant);
  return [...counts].sort(([a], [b]) => (a < b ? -1 : 1));
}

export const orders = (n: number): string => (n === 1 ? "1 order" : `${n} orders`);

export function describeStop(c: Halt | Resume | CancelAll | OperatorCancel | Disable | Enable): string {
  switch (c.type) {
    case "Halt":
      return "Halt the market";
    case "Resume":
      return "Resume trading";
    case "CancelAll":
      return `Cancel all orders of ${c.participant}`;
    case "OperatorCancel":
      return `Operator cancels all orders of ${c.everybody === true ? "everybody" : c.participant}`;
    case "Disable":
      return `Disable ${c.participant}`;
    case "Enable":
      return `Enable ${c.participant}`;
  }
}

export function describeStopped(o: Extract<Output, { type: "Halted" | "Resumed" | "AllCancelled" | "CancelAllRejected" | "Disabled" | "Enabled" }>): string {
  switch (o.type) {
    case "Halted":
      return `The market is halted since event ${o.since}`;
    case "Resumed":
      return o.since === null ? "The market was not halted" : `Trading goes on. It was halted since event ${o.since}`;
    case "AllCancelled":
      return o.orders === 0 ? "There was no open order to cancel" : `${orders(o.orders)} cancelled`;
    case "CancelAllRejected":
      return "Nothing was cancelled: in this part of the auction only the operator can cancel orders";
    case "Disabled":
      return `This trader is disabled since event ${o.since}`;
    case "Enabled":
      return o.since === null ? "This trader was not disabled" : `This trader may trade again. He was disabled since event ${o.since}`;
  }
}

/** So many outputs of one event are shown one by one. One event can have a hundred thousand. */
export const SHOWN = 40;

/** The first ones, how many are left out, and the last one, which says how many orders it were. */
export function shortened<T>(outputs: readonly T[], most = SHOWN): { readonly first: readonly T[]; readonly more: number; readonly last: readonly T[] } {
  if (outputs.length <= most + 1) return { first: outputs, more: 0, last: [] };
  return { first: outputs.slice(0, most), more: outputs.length - most - 1, last: outputs.slice(-1) };
}
