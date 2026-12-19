// Type-level tests. This file is never executed; `npm run typecheck` checks it.
// Each `@ts-expect-error` line MUST be a compile error. If it ever compiles,
// TypeScript reports "Unused '@ts-expect-error' directive" and typecheck fails.

import { assertNever, price, type Command, type OrderId, type Price } from "../../src/domain/types.js";

declare function takesPrice(p: Price): void;
declare function takesOrderId(id: OrderId): void;

// 1. A raw number can't be passed where Price is expected.
// @ts-expect-error raw number is not a Price
takesPrice(100);

// 2. One brand can't stand in for another.
declare const somePrice: Price;
// @ts-expect-error Price is not an OrderId
takesOrderId(somePrice);

// 3. A Result must be checked before its value is used.
const r = price(100);
// @ts-expect-error `value` only exists after checking r.ok
takesPrice(r.value);
if (r.ok) takesPrice(r.value); // fine after the check

// 4. An exhaustive switch over Command compiles.
export function exhaustive(cmd: Command): string {
  switch (cmd.type) {
    case "NewLimit":
      return "new";
    case "NewMarket":
      return "market";
    case "NewIOC":
      return "ioc";
    case "NewFOK":
      return "fok";
    case "Cancel":
      return "cancel";
    case "Amend":
      return "amend";
    default:
      return assertNever(cmd);
  }
}

// 5. A non-exhaustive switch over Command fails to compile.
export function missingCancel(cmd: Command): string {
  switch (cmd.type) {
    case "NewLimit":
      return "new";
    default:
      // @ts-expect-error Cancel is not handled, so cmd is not `never` here
      return assertNever(cmd);
  }
}
