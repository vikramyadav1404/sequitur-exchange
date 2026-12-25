import { useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import type { Checkpoint } from "../../../src/replay/replay.js";
import { STP_MODES, type EngineCommand, type OrderId, type ParticipantId, type PhaseName, type Side, type StpMode } from "../../../src/domain/types.js";
import { Hash, Icon, OutputList, Panel, Stat, TradesTape } from "../components/Bits.js";
import { Ladder, type LevelKey } from "../components/Ladder.js";
import { PriceChart } from "../components/PriceChart.js";
import { DisabledNotice, HaltControls, HaltNotice, SureButton } from "../components/Halt.js";
import { MarketPhase } from "../components/MarketPhase.js";
import { OnItsWay } from "../components/OnItsWay.js";
import { Lots, Positions } from "../components/Positions.js";
import { Queue } from "../components/Queue.js";
import { AWAY_S, awayText, wasForAbsence } from "../exchange/away.js";
import { amendCommand, amendHint, openAmend, type AmendForm } from "../exchange/amend.js";
import {
  buildCommand,
  cancelCommand,
  describeCommand,
  phaseCommand,
  PHASE_SHORT,
  STP_LABELS,
  LiveSession,
  type HistoryEntry,
  type MarketView,
  type OrderType,
  type PhaseForm,
} from "../exchange/session.js";
import { RemoteSession } from "../exchange/remote.js";
import { orders } from "../exchange/stop.js";

/** After a click no other command can be sent for so long, so a double click is one order. Windows waits half a second for one. */
const CLICK_MS = 500;

type Props = {
  readonly session: MarketView;
  readonly trader: string;
  readonly sampleCheckpoints: readonly Checkpoint[];
  /** Replay every event since the first one, if this page has begun with a state. */
  readonly onLoadAll: () => void;
};

export function Trade({ session, trader, sampleCheckpoints, onLoadAll }: Props) {
  // The session is mutable (it wraps the engine) and says when it has changed.
  const version = useSyncExternalStore(session.subscribe, session.version);
  const [side, setSide] = useState<Side>("Buy");
  const [type, setType] = useState<OrderType>("Limit");
  const [priceText, setPriceText] = useState("99");
  const [qtyText, setQtyText] = useState("5");
  const [postOnly, setPostOnly] = useState(false);
  const [stp, setStp] = useState<StpMode>("CancelResting");
  const [amending, setAmending] = useState<AmendForm | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [last, setLast] = useState<HistoryEntry | undefined>();
  const [sending, setSending] = useState(false);
  const busy = useRef(false); // the same, but known at once, also before the page is drawn again
  const [level, setLevel] = useState<LevelKey | undefined>({ side: "Sell", price: 104 });

  const view = useMemo(() => {
    const l2 = session.l2();
    return {
      l2,
      snapshot: session.snapshot(),
      trades: session.trades(),
      hash: session.hashNow(),
      lastPrice: session.lastPrice(),
      lots: session.knowsAll ? undefined : session.lots(),
      lastSeq: session.lastSeq(),
      mine: session.openOrders(trader),
      recent: session.history.slice(-8).reverse(),
      bestBid: l2.bids[0]?.[0],
      bestAsk: l2.asks[0]?.[0],
      resting: session.snapshot().bids.concat(session.snapshot().asks).reduce((n, l) => n + l.orders.length, 0),
      phase: session.phase(),
      phaseName: session.phaseName(),
      haltedAt: session.haltedAt(),
      disabledSince: session.disabledSince(trader),
      everybody: session.isOperator ? session.everybody() : [],
      open: session.openCounts(),
      indicative: session.indicative(),
      positions: session.positions(),
    };
  }, [session, trader, version]);

  const expected = new Map(sampleCheckpoints.map((c) => [c.seq as number, c.stateHash]));

  /** Send a command and show the engine's answer. Returns a text if there is no answer to show. */
  const submit = async (command: EngineCommand): Promise<string | undefined> => {
    if (busy.current) return undefined; // the second half of a double click
    const free = (is: boolean) => {
      busy.current = !is;
      setSending(!is);
    };
    free(false);
    const clicked = Date.now();
    const r = await session.send(command, trader);
    setTimeout(() => free(true), Math.max(0, CLICK_MS - (Date.now() - clicked)));
    if (!r.ok) return r.error;
    setLast(r.value);
    return undefined;
  };

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const cmd = buildCommand({ side, type, price: priceText, qty: qtyText, postOnly, stp }, session.nextOrderId(), trader);
    if (!cmd.ok) {
      setError(cmd.error);
      return;
    }
    setError(await submit(cmd.value));
  };

  const cancel = async (id: OrderId) => setError(await submit(cancelCommand(id)));
  const cancelMine = async () => setError(await submit({ type: "CancelAll", participant: trader as ParticipantId }));

  const sendAmend = async (e: FormEvent) => {
    e.preventDefault();
    if (amending === undefined) return;
    const cmd = amendCommand(amending);
    if (!cmd.ok) {
      setAmending({ ...amending, error: cmd.error });
      return;
    }
    const refused = await submit(cmd.value);
    setAmending(refused === undefined ? undefined : { ...amending, error: refused });
  };

  const changePhase = async (to: PhaseName, form: PhaseForm): Promise<string | undefined> => {
    const cmd = phaseCommand(to, form);
    return cmd.ok ? submit(cmd.value) : cmd.error;
  };

  const inAuction = view.phase.kind === "ClosingAuction";
  const isHalted = view.haltedAt > 0;
  const label = (who: string): string => (who === trader ? `${who} (you)` : session.label(who));
  const allMine = view.open.find(([who]) => who === trader)?.[1] ?? 0; // also the ones that wait for the uncross

  const stop = session.isOperator && (
    <Panel title="Stop trading" aside={<span className="muted small">operator</span>}>
      <HaltControls halted={isHalted} open={view.open} everybody={view.everybody} disabledSince={(who) => session.disabledSince(who)} label={(who) => session.label(who)} busy={sending} onSend={submit} />
    </Panel>
  );

  const pickLevel = (l: LevelKey) => {
    setLevel(l);
    setPriceText(String(l.price));
  };

  return (
    <div className="page">
      {session.onItsWay && <OnItsWay sent={session.onItsWay} />}
      {isHalted && <HaltNotice since={view.haltedAt} mayCancel={!["AuctionNoCancel", "AuctionRandomClose"].includes(view.phaseName)} />}
      {view.disabledSince !== undefined && <DisabledNotice since={view.disabledSince} />}
      <div className="stats">
        <Stat label="Last trade" value={view.lastPrice ?? "–"} />
        <Stat label="Best bid" value={view.bestBid ?? "–"} tone="bid" />
        <Stat label="Best ask" value={view.bestAsk ?? "–"} tone="ask" />
        <Stat label="Spread" value={view.bestBid !== undefined && view.bestAsk !== undefined ? view.bestAsk - view.bestBid : "–"} />
        <Stat label="Resting orders" value={view.resting} />
        <Stat label="Events" value={view.lastSeq} />
        <Stat label="Phase" value={isHalted ? "Halted" : PHASE_SHORT[view.phaseName]} />
      </div>

      <div className="grid-3">
        <div className="col">
          {session.shared && stop /* whoever operates a server needs it at once, without scrolling */}
          <Panel title="Order book" aside={<span className="muted small">from the public feed</span>}>
            <Ladder book={view.l2} selected={level} onSelect={pickLevel} />
          </Panel>
          <Panel title={level ? `Queue at ${level.side === "Buy" ? "bid" : "ask"} ${level.price}` : "Queue"} aside={<span className="muted small">engine view</span>}>
            <Queue snapshot={view.snapshot} level={level} me={trader} />
          </Panel>
        </div>

        <div className="col">
          <Panel title="New order">
            <form className="ticket" onSubmit={send} noValidate>
              <div className="segmented two" role="group" aria-label="Side">
                <button type="button" className={side === "Buy" ? "on buy" : ""} aria-pressed={side === "Buy"} onClick={() => setSide("Buy")}>
                  Buy
                </button>
                <button type="button" className={side === "Sell" ? "on sell" : ""} aria-pressed={side === "Sell"} onClick={() => setSide("Sell")}>
                  Sell
                </button>
              </div>
              <div className="segmented four" role="group" aria-label="Order type">
                {(["Limit", "Market", "IOC", "FOK"] as const).map((t) => (
                  <button key={t} type="button" className={type === t ? "on" : ""} aria-pressed={type === t} onClick={() => setType(t)}>
                    {t}
                  </button>
                ))}
              </div>
              <div className="ticket-fields">
                <label className="field">
                  <span>Price</span>
                  <input
                    inputMode="numeric"
                    value={type === "Market" ? "" : priceText}
                    placeholder={type === "Market" ? "any price" : ""}
                    disabled={type === "Market"}
                    onChange={(e) => {
                      setPriceText(e.target.value);
                      setError(undefined);
                    }}
                  />
                </label>
                <label className="field">
                  <span>Quantity</span>
                  <input
                    inputMode="numeric"
                    value={qtyText}
                    onChange={(e) => {
                      setQtyText(e.target.value);
                      setError(undefined);
                    }}
                  />
                </label>
              </div>
              {type === "Limit" && (
                <label className="check">
                  <input type="checkbox" checked={postOnly} onChange={(e) => setPostOnly(e.target.checked)} />
                  Post-only (rejected if it would trade on arrival)
                </label>
              )}
              <label className="field">
                <span>If it would trade with your own order</span>
                <select value={stp} onChange={(e) => setStp(e.target.value as StpMode)}>
                  {STP_MODES.map((m) => (
                    <option key={m} value={m}>
                      {STP_LABELS[m]}
                    </option>
                  ))}
                </select>
              </label>
              <p className="hint">
                {type === "Limit" && !postOnly && "Matches what it can at your price or better; the rest waits in the book."}
                {type === "Limit" && postOnly && "Only rests in the book; if it would match right away it is rejected."}
                {type === "FOK" && "Fills the whole quantity up to your price right now, or does nothing."}
                {type === "Market" && !inAuction && "Takes whatever is in the book at any price; the rest is cancelled."}
                {type === "Market" && inAuction && "At-auction order: waits for the uncross and fills first at the auction price."}
                {inAuction && type !== "Market" && type !== "Limit" && "IOC and FOK are refused during the auction."}
                {type === "IOC" && "Matches up to your price right now; the rest is cancelled."}
              </p>
              {error && (
                <p className="field-error" role="alert">
                  {error}
                </p>
              )}
              <button type="submit" className={`btn block ${side === "Buy" ? "buy" : "sell"}`} disabled={sending || view.disabledSince !== undefined}>
                {side} {type === "Market" ? "at market" : type === "IOC" ? "IOC" : type === "FOK" ? "FOK" : postOnly ? "post-only" : "limit"}
                {!session.shared && ` · event ${view.lastSeq + 1}`}
              </button>
            </form>
          </Panel>

          <Panel title="Engine response" aside={last ? <span className="muted small">event {last.event.seq}</span> : undefined}>
            {last ? (
              <>
                <p className="mono">{describeCommand(last.event.command)}</p>
                <OutputList outputs={last.outputs} />
              </>
            ) : (
              <p className="muted">Place an order to see what the engine returns.</p>
            )}
          </Panel>

          <Panel title="Market phase" aside={<span className="muted small">a logged command</span>}>
            <MarketPhase
              phase={view.phase}
              current={view.phaseName}
              halted={isHalted}
              indicative={view.indicative}
              trader={trader}
              suggestedReference={view.lastPrice}
              lastSeq={view.lastSeq}
              mayChange={session.isOperator}
              busy={sending}
              onChange={changePhase}
            />
          </Panel>

          {!session.shared && stop}

          <Panel title="Your open orders" aside={<span className="muted small">{trader}</span>}>
            {view.mine.length === 0 ? (
              <p className="muted">Nothing resting. Limit orders that don't fully match show up here.</p>
            ) : (
              <ul className="mine-list">
                {view.mine.map((o) => (
                  <li key={o.orderId}>
                    <span className={o.side === "Buy" ? "bid-text" : "ask-text"}>{o.side}</span>
                    <span className="mono">
                      {o.qty} @ {o.price}
                    </span>
                    <span className="muted small">
                      #{o.orderId} · place {o.queuePosition}
                      {o.filled > 0 && ` · ${o.filled} of ${o.filled + o.qty} filled`}
                    </span>
                    <span className="row-buttons">
                      <button type="button" className="btn small ghost" onClick={() => setAmending(amending?.id === o.orderId ? undefined : openAmend(o))}>
                        Amend
                      </button>
                      <button type="button" className="btn small ghost" disabled={sending} onClick={() => cancel(o.orderId)}>
                        Cancel
                      </button>
                    </span>
                    {amending?.id === o.orderId && (
                      <form className="amend" onSubmit={sendAmend} noValidate>
                        <label className="field">
                          <span>New price</span>
                          <input inputMode="numeric" value={amending.price} onChange={(e) => setAmending({ ...amending, price: e.target.value, error: undefined })} />
                        </label>
                        <label className="field">
                          <span>Whole quantity</span>
                          <input inputMode="numeric" value={amending.whole} onChange={(e) => setAmending({ ...amending, whole: e.target.value, error: undefined })} />
                        </label>
                        <button type="submit" className="btn small" disabled={sending}>
                          Send amend
                        </button>
                        <p className="hint">{amendHint(amending, o)}</p>
                        {amending.error && (
                          <p className="field-error" role="alert">
                            {amending.error}
                          </p>
                        )}
                      </form>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {session instanceof RemoteSession && session.cancelAfter !== undefined && (
              <label className="check">
                <input type="checkbox" checked={session.cancelAfter > 0} onChange={(e) => void session.setCancelAfter(e.target.checked ? AWAY_S : 0).then((r) => setError(r.ok ? undefined : r.error))} />
                {awayText(session.cancelAfter)}
              </label>
            )}
            {allMine > 1 && (
              <SureButton
                label={`Cancel all my ${orders(allMine)}`}
                question="All your open orders, also the ones that wait for an auction. This can't be undone."
                disabled={sending}
                onYes={cancelMine}
              />
            )}
          </Panel>
        </div>

        <div className="col">
          <Panel title="Trade prices">
            <PriceChart trades={view.trades} {...(session.knowsAll ? {} : { empty: "Too few trades since this page was opened." })} />
          </Panel>
          <Panel title="Trades">
            <TradesTape trades={view.trades} rows={8} {...(session.knowsAll ? {} : { empty: "No trades since this page was opened." })} />
          </Panel>
          <Panel title="Positions" aside={<span className="muted small">{session.knowsAll ? "FIFO, ticks × lots" : "lots"}</span>}>
            {view.lots === undefined ? <Positions rows={view.positions} me={trader} label={label} /> : <Lots rows={view.lots} me={trader} label={label} />}
          </Panel>
          <Panel title="State hash" aside={<span className="muted small">seq {view.hash.seq}</span>}>
            <Hash value={view.hash.hash} />
            {session instanceof RemoteSession && (
              <>
                <p className="hint">
                  {session.checked() === 0
                    ? "This page replays the server's log. The first comparison with the server's hash is still to come."
                    : `This page replays the server's log. After event ${session.checked()} it had the same hash as the server.`}
                </p>
                {session.given !== undefined && (
                  <p className="hint">
                    It began with the server's state after event {session.given.seq}, not with the first event. So the first {session.given.seq} events were not checked here, and what somebody has paid
                    for his position is not known.{" "}
                    <button type="button" className="btn small ghost" onClick={onLoadAll}>
                      Replay all of them
                    </button>
                  </p>
                )}
                {session.hasCompared() && <p className="hint">All events since the first one were replayed here, and they give the state that the server had given before.</p>}
              </>
            )}
            <ul className="checkpoints">
              {(session instanceof LiveSession ? session.checkpoints() : []).slice(-5).map((c) => {
                const want = expected.get(c.seq);
                const status = want === undefined ? "new" : want === c.stateHash ? "match" : "differs";
                return (
                  <li key={c.seq} className={`cp-${status}`}>
                    {status === "match" ? Icon.check : status === "differs" ? Icon.cross : <span className="cp-dot" aria-hidden="true" />}
                    <span className="mono">seq {c.seq}</span>
                    <span className="muted small">
                      {status === "match" && "same as the sample checkpoint"}
                      {status === "differs" && "differs from the sample checkpoint"}
                      {status === "new" && "your trading, no sample to compare"}
                    </span>
                  </li>
                );
              })}
            </ul>
          </Panel>
          <Panel title="Event log">
            <ol className="events">
              {view.recent.map((h) => (
                <li key={h.event.seq}>
                  <span className="muted mono">{h.event.seq}</span>
                  <span className="mono">{describeCommand(h.event.command)}</span>
                  {h.owner !== "sample" && h.owner !== "" && <span className="tag">{session.label(h.owner)}{wasForAbsence(h.event) && " was gone"}</span>}
                </li>
              ))}
            </ol>
          </Panel>
        </div>
      </div>
    </div>
  );
}
