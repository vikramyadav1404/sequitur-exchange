// Type-level tests for the order lifecycle (D21). Never executed; `npm run typecheck` checks it.
// Each `@ts-expect-error` line MUST be a compile error.

import { cancel, fill, resting, type FinishedState, type LiveState } from "../../src/book/lifecycle.js";

const live: LiveState = resting(5);
const afterFill = fill(live, 2); // PartiallyFilled | Filled
declare const filled: FinishedState;

// 1. A live order can be cancelled.
export const ok1 = cancel(live);

// 2. A finished order (Filled or Cancelled) can't be cancelled: there is no such transition.
// @ts-expect-error a FinishedState is not a LiveState
export const bad1 = cancel(filled);

// 3. Nor can a cancelled order be cancelled again.
// @ts-expect-error cancel() returns a Cancelled state, which has no transitions
export const bad2 = cancel(cancel(live));

// 4. The result of a fill may be Filled, so it must be checked before cancelling.
// @ts-expect-error afterFill might be Filled
export const bad3 = cancel(afterFill);
export const ok2 = afterFill.kind === "PartiallyFilled" ? cancel(afterFill) : undefined;

// 5. A filled order can't be filled again either.
// @ts-expect-error a FinishedState is not a LiveState
export const bad4 = fill(filled, 1);
