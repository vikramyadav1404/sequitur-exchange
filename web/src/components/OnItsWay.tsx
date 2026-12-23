// What is known about a command that was sent to the server and has no definite answer yet (D60). It never says that an
// order was not placed: without an answer nobody can know that.

import { describeUnsent, type OnItsWay as Sent } from "../exchange/session.js";

export function OnItsWay({ sent }: { sent: Sent }) {
  const { command, state } = sent;
  return (
    <div className={`on-its-way ${state === "sending" ? "quiet" : ""}`} role="status">
      <p>
        <strong className="mono">{describeUnsent(command)}</strong>{" "}
        {state === "sending" && "is on its way."}
        {state === "asking again" && "has no answer yet. Asking again; it counts only once."}
        {state === "not confirmed" && "is not confirmed. The server does not answer. If it got there, it shows up in the event log."}
      </p>
      {state === "not confirmed" && (
        <div className="actions">
          <button type="button" className="btn small primary" onClick={sent.askAgain}>
            Ask again
          </button>
          <button type="button" className="btn small ghost" onClick={sent.leaveIt}>
            Leave it
          </button>
        </div>
      )}
    </div>
  );
}
