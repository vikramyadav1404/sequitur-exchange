// A trading halt (D88): what it means, for everybody, and the operator's buttons for it. Each of them is a logged command, like an order.

import { useRef, useState } from "react";
import type { EngineCommand, ParticipantId } from "../../../src/domain/types.js";
import { orders } from "../exchange/stop.js";

/** To be seen at once, by everybody. `mayCancel`: a halt gives nobody a right that the phase does not give him. */
export function HaltNotice({ since, mayCancel }: { readonly since: number; readonly mayCancel: boolean }) {
  return (
    <div className="halted" role="status">
      <p>
        <strong>The market is halted</strong> since event {since}. New orders and changes are refused, and nothing trades.{" "}
        {mayCancel ? "You can still cancel your orders." : "In this part of the auction only the operator can cancel orders."}
      </p>
    </div>
  );
}

/** A second click has to come later than this, so that a double click does not answer its own question. */
const THINK_MS = 500;

/** A button that asks once more, for what can't be undone. */
export function SureButton({ label, question, disabled, onYes }: { readonly label: string; readonly question: string; readonly disabled: boolean; readonly onYes: () => void }) {
  const [asking, setAsking] = useState(false);
  const asked = useRef(0);
  if (!asking) {
    const ask = () => {
      asked.current = Date.now();
      setAsking(true);
    };
    return (
      <button type="button" className="btn block ghost" disabled={disabled} onClick={ask}>
        {label}
      </button>
    );
  }
  const yes = () => {
    if (Date.now() - asked.current < THINK_MS) return;
    setAsking(false);
    onYes();
  };
  return (
    <div className="sure" role="group" aria-label={label}>
      <p className="hint">{question}</p>
      <div className="row-buttons">
        <button type="button" className="btn small sell" disabled={disabled} onClick={yes}>
          Yes, cancel
        </button>
        <button type="button" className="btn small ghost" onClick={() => setAsking(false)}>
          No
        </button>
      </div>
    </div>
  );
}

type Props = {
  readonly halted: boolean;
  /** Everybody who has open orders, and how many. */
  readonly open: readonly (readonly [who: string, orders: number])[];
  /** With the name, which the operator knows. */
  readonly label: (who: string) => string;
  readonly busy: boolean;
  readonly onSend: (command: EngineCommand) => Promise<string | undefined>; // an error message, if it was refused
};

/** Only for the operator. */
export function HaltControls({ halted, open, label, busy, onSend }: Props) {
  const [wanted, setWanted] = useState("");
  const [error, setError] = useState<string | undefined>();
  const send = async (command: EngineCommand) => setError(await onSend(command));
  const all = open.reduce((n, [, count]) => n + count, 0);
  const chosen = open.find(([who]) => who === wanted) ?? open[0];
  return (
    <div className="halt-controls">
      <button type="button" className={`btn block ${halted ? "primary" : "sell"}`} disabled={busy} onClick={() => send({ type: halted ? "Resume" : "Halt" })}>
        {halted ? "Resume trading" : "Halt the market"}
      </button>
      <p className="hint">{halted ? "The phase and the limits can be changed before trading goes on." : "Stops everything but cancels, in every phase. An auction waits."}</p>
      {chosen === undefined ? (
        <p className="hint">Nobody has an open order.</p>
      ) : (
        <>
          <label className="field">
            <span>Cancel the orders of</span>
            <select value={chosen[0]} onChange={(e) => setWanted(e.target.value)}>
              {open.map(([who, count]) => (
                <option key={who} value={who}>
                  {label(who)}: {count}
                </option>
              ))}
            </select>
          </label>
          <SureButton
            key={chosen[0]}
            label={`Cancel ${orders(chosen[1])} of ${label(chosen[0])}`}
            question={`All open orders of ${label(chosen[0])}, whatever they are by then. This can't be undone.`}
            disabled={busy}
            onYes={() => send({ type: "OperatorCancel", participant: chosen[0] as ParticipantId })}
          />
          <SureButton label={`Cancel all ${orders(all)} of everybody`} question="All open orders of the whole market, whatever they are by then. This can't be undone." disabled={busy} onYes={() => send({ type: "OperatorCancel", everybody: true })} />
        </>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
