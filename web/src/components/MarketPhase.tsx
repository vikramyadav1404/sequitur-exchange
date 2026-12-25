// Market phase panel (D42, D43): current phase, auction details, indicative uncross, and the
// phase changes the engine allows from here. Every change is a logged command, like an order.

import { useState, type FormEvent } from "react";
import { transitionAllowed, type TradingPhase } from "../../../src/auction/phase.js";
import { PHASE_NAMES, type PhaseName } from "../../../src/domain/types.js";
import type { Indicative } from "../../../src/marketdata/feed.js";
import { PHASE_LABELS, type PhaseForm } from "../exchange/session.js";

const HELP: Record<PhaseName, string> = {
  PreOpen: "Only cancels are accepted; new orders are rejected until continuous trading.",
  Continuous: "Orders match as they arrive.",
  AuctionInput: "Orders rest without matching. Limits must be inside the band; market orders become at-auction orders. Cancel and amend allowed.",
  AuctionNoCancel: "Still no matching. No cancels or amends; new limits only between the lowest ask and the highest bid.",
  AuctionRandomClose: "Like no-cancel, but the auction closes by itself at a seeded event.",
  Closed: "Only cancels are accepted. If a closing auction ran, it uncrossed at one price.",
};

type Props = {
  readonly phase: TradingPhase;
  readonly current: PhaseName;
  readonly halted: boolean; // then this is how it goes on after the halt (D88)
  readonly indicative: Indicative | undefined;
  readonly trader: string;
  readonly suggestedReference: number | undefined;
  readonly lastSeq: number;
  readonly mayChange: boolean;
  readonly busy: boolean; // a command is on its way
  readonly onChange: (to: PhaseName, form: PhaseForm) => Promise<string | undefined>; // an error message, if it was refused
};

export function MarketPhase({ phase, current, halted, indicative, trader, suggestedReference, lastSeq, mayChange, busy, onChange }: Props) {
  const [edited, setEdited] = useState<PhaseForm>({ referencePrice: "", bandPercent: "10", seed: "7", window: "5" });
  const [refTouched, setRefTouched] = useState(false);
  // Until the user types a reference price, follow the last trade.
  const form: PhaseForm = refTouched ? edited : { ...edited, referencePrice: String(suggestedReference ?? 100) };
  const [error, setError] = useState<string | undefined>();
  const next = mayChange ? PHASE_NAMES.filter((to) => transitionAllowed(current, to)) : [];
  const set = (k: keyof PhaseForm) => (e: { target: { value: string } }) => {
    if (k === "referencePrice") setRefTouched(true);
    setEdited({ ...form, [k]: e.target.value });
    setError(undefined);
  };
  const go = (to: PhaseName) => async (e: FormEvent) => {
    e.preventDefault();
    setError(await onChange(to, form));
  };

  return (
    <div className="phase">
      <p className="phase-now">
        <span className={`tag phase-${phase.kind}`}>{PHASE_LABELS[current]}</span>
      </p>
      <p className="hint">
        {halted && "When the halt ends: "}
        {HELP[current]}
      </p>
      {!mayChange && <p className="hint">Only the operator of this server can change the phase.</p>}

      {phase.kind === "ClosingAuction" && (
        <dl className="facts">
          <dt>Reference</dt>
          <dd className="mono">{phase.referencePrice}</dd>
          <dt>Band</dt>
          <dd className="mono">
            {phase.band[0]} – {phase.band[1]}
          </dd>
          {phase.stage.kind !== "Input" && (
            <>
              <dt>New limits</dt>
              <dd className="mono">
                {phase.stage.lo} – {phase.stage.hi}
              </dd>
            </>
          )}
          {phase.stage.kind === "RandomClose" && (
            <>
              <dt>Closes</dt>
              <dd className="mono">before event {phase.stage.closeAt}{phase.stage.closeAt <= lastSeq + 1 ? " (next event)" : ""}</dd>
            </>
          )}
          <dt>Indicative</dt>
          <dd className="mono">
            {indicative === undefined || indicative.price === null
              ? "no uncross yet"
              : `${indicative.volume} @ ${indicative.price}${indicative.imbalance > 0 ? `, ${indicative.imbalance} more ${indicative.imbalanceSide === "Buy" ? "buying" : "selling"}` : ", balanced"}`}
          </dd>
          <dt>At-auction</dt>
          <dd className="mono">
            {phase.atAuction.length === 0
              ? "none waiting"
              : phase.atAuction.map((o) => `${o.side === "Buy" ? "B" : "S"}${o.qty}${o.participant === trader ? "*" : ""}`).join(" ")}
          </dd>
        </dl>
      )}

      <div className="phase-actions">
        {next.map((to) => (
          <form key={to} className="phase-form" onSubmit={go(to)} noValidate>
            {to === "AuctionInput" && (
              <div className="ticket-fields">
                <label className="field">
                  <span>Reference price</span>
                  <input inputMode="numeric" value={form.referencePrice} onChange={set("referencePrice")} />
                </label>
                <label className="field">
                  <span>Band ± %</span>
                  <input inputMode="numeric" value={form.bandPercent} onChange={set("bandPercent")} />
                </label>
              </div>
            )}
            {to === "AuctionRandomClose" && (
              <div className="ticket-fields">
                <label className="field">
                  <span>Seed</span>
                  <input inputMode="numeric" value={form.seed} onChange={set("seed")} />
                </label>
                <label className="field">
                  <span>Window (events)</span>
                  <input inputMode="numeric" value={form.window} onChange={set("window")} />
                </label>
              </div>
            )}
            <button type="submit" className="btn block ghost" disabled={busy}>
              {to === "Closed" && current.startsWith("Auction") ? "Close now (uncross)" : `Go to: ${PHASE_LABELS[to]}`}
            </button>
          </form>
        ))}
      </div>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
