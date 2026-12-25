// THE TIMER FOR WHOEVER IS GONE, ON THE PAGE (D94). It is off until the trader ticks the box. The page asks for news all the time, and every question is a sign
// of life, so there is nothing more to send. No browser code, so the tests run it as it is.

/** The page offers one time only. It asks for news at least every 25 seconds, and one of these questions may get lost. */
export const AWAY_S = 60;
/** What the ref of a CancelAll begins with that the server has sent (src/server/absent.ts). */
const MARK = "disconnected-";

/** Has the server sent this command for a trader who was gone? */
export const wasForAbsence = (e: { readonly ref?: string; readonly command: { readonly type: string } }): boolean => e.command.type === "CancelAll" && e.ref?.startsWith(MARK) === true;
export const awayText = (seconds: number): string =>
  seconds === 0 ? `Cancel all my orders if this page is closed or loses its connection for ${AWAY_S} seconds` : `If nothing is heard from me for ${seconds} seconds, all my orders are cancelled`;
