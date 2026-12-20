import { useMemo, useState, type FormEvent } from "react";
import type { Checkpoint } from "../../../src/replay/replay.js";
import { STP_MODES, type OrderId, type PhaseName, type Side, type StpMode } from "../../../src/domain/types.js";
import { Hash, Icon, OutputList, Panel, Stat, TradesTape } from "../components/Bits.js";
import { Ladder, type LevelKey } from "../components/Ladder.js";
import { PriceChart } from "../components/PriceChart.js";
import { MarketPhase } from "../components/MarketPhase.js";
import { Positions } from "../components/Positions.js";
import { Queue } from "../components/Queue.js";
import {
  amendCommand,
  buildCommand,
  cancelCommand,
  describeCommand,
  phaseCommand,
  PHASE_SHORT,
  STP_LABELS,
  type HistoryEntry,
  type LiveSession,
  type OpenOrder,
  type OrderType,
  type PhaseForm,
} from "../exchange/session.js";

type Props = {
  readonly session: LiveSession;
  readonly trader: string;
  readonly sampleCheckpoints: readonly Checkpoint[];
};

export function Trade({ session, trader, sampleCheckpoints }: Props) {
  // The session is mutable (it wraps the engine); bump this after each submit to re-render.
  const [version, setVersion] = useState(0);
  const [side, setSide] = useState<Side>("Buy");
  const [type, setType] = useState<OrderType>("Limit");
  const [priceText, setPriceText] = useState("99");
  const [qtyText, setQtyText] = useState("5");
  const [postOnly, setPostOnly] = useState(false);
  const [stp, setStp] = useState<StpMode>("CancelResting");
  const [amending, setAmending] = useState<{ id: OrderId; price: string; qty: string; error?: string } | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [last, setLast] = useState<HistoryEntry | undefined>();
  const [level, setLevel] = useState<LevelKey | undefined>({ side: "Sell", price: 104 });

  const view = useMemo(() => {
    const l2 = session.l2();
    return {
      l2,
      snapshot: session.snapshot(),
      trades: session.trades(),
      hash: session.stateHash(),
      lastSeq: session.lastSeq(),
      checkpoints: session.checkpoints(),
      mine: session.openOrders(trader),
      recent: session.history.slice(-8).reverse(),
      bestBid: l2.bids[0]?.[0],
      bestAsk: l2.asks[0]?.[0],
      resting: session.snapshot().bids.concat(session.snapshot().asks).reduce((n, l) => n + l.orders.length, 0),
      phase: session.phase(),
      phaseName: session.phaseName(),
      indicative: session.indicative(),
      positions: session.positions(),
    };
  }, [session, trader, version]);

  const lastTrade = view.trades[view.trades.length - 1];
  const expected = new Map(sampleCheckpoints.map((c) => [c.seq as number, c.stateHash]));

  const send = (e: FormEvent) => {
    e.preventDefault();
    const cmd = buildCommand({ side, type, price: priceText, qty: qtyText, postOnly, stp }, session.nextOrderId(), trader);
    if (!cmd.ok) {
      setError(cmd.error);
      return;
    }
    setError(undefined);
    setLast(session.submit(cmd.value, trader));
    setVersion((v) => v + 1);
  };

  const cancel = (id: OrderId) => {
    setLast(session.submit(cancelCommand(id), trader));
    setVersion((v) => v + 1);
  };

  const startAmend = (o: OpenOrder) => setAmending({ id: o.orderId, price: String(o.price), qty: String(o.qty) });

  const sendAmend = (e: FormEvent, o: OpenOrder) => {
    e.preventDefault();
    if (amending === undefined) return;
    const cmd = amendCommand(o.orderId, amending.price, amending.qty, o);
    if (!cmd.ok) {
      setAmending({ ...amending, error: cmd.error });
      return;
    }
    setAmending(undefined);
    setLast(session.submit(cmd.value, trader));
    setVersion((v) => v + 1);
  };

  const changePhase = (to: PhaseName, form: PhaseForm): string | undefined => {
    const cmd = phaseCommand(to, form);
    if (!cmd.ok) return cmd.error;
    setLast(session.submit(cmd.value, trader));
    setVersion((v) => v + 1);
    return undefined;
  };

  const inAuction = view.phase.kind === "ClosingAuction";

  const pickLevel = (l: LevelKey) => {
    setLevel(l);
    setPriceText(String(l.price));
  };

  return (
    <div className="page">
      <div className="stats">
        <Stat label="Last trade" value={lastTrade ? lastTrade.price : "–"} />
        <Stat label="Best bid" value={view.bestBid ?? "–"} tone="bid" />
        <Stat label="Best ask" value={view.bestAsk ?? "–"} tone="ask" />
        <Stat label="Spread" value={view.bestBid !== undefined && view.bestAsk !== undefined ? view.bestAsk - view.bestBid : "–"} />
        <Stat label="Resting orders" value={view.resting} />
        <Stat label="Events" value={view.lastSeq} />
        <Stat label="Phase" value={PHASE_SHORT[view.phaseName]} />
      </div>

      <div className="grid-3">
        <div className="col">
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
              <button type="submit" className={`btn block ${side === "Buy" ? "buy" : "sell"}`}>
                {side} {type === "Market" ? "at market" : type === "IOC" ? "IOC" : type === "FOK" ? "FOK" : postOnly ? "post-only" : "limit"} · event {view.lastSeq + 1}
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
              indicative={view.indicative}
              trader={trader}
              suggestedReference={lastTrade?.price}
              lastSeq={view.lastSeq}
              onChange={changePhase}
            />
          </Panel>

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
                    <span className="muted small">#{o.orderId} · place {o.queuePosition}</span>
                    <span className="row-buttons">
                      <button type="button" className="btn small ghost" onClick={() => (amending?.id === o.orderId ? setAmending(undefined) : startAmend(o))}>
                        Amend
                      </button>
                      <button type="button" className="btn small ghost" onClick={() => cancel(o.orderId)}>
                        Cancel
                      </button>
                    </span>
                    {amending?.id === o.orderId && (
                      <form className="amend" onSubmit={(e) => sendAmend(e, o)} noValidate>
                        <label className="field">
                          <span>New price</span>
                          <input inputMode="numeric" value={amending.price} onChange={(e) => setAmending({ ...amending, price: e.target.value, error: undefined })} />
                        </label>
                        <label className="field">
                          <span>New quantity left</span>
                          <input inputMode="numeric" value={amending.qty} onChange={(e) => setAmending({ ...amending, qty: e.target.value, error: undefined })} />
                        </label>
                        <button type="submit" className="btn small">
                          Send amend
                        </button>
                        <p className="hint">Same price and less quantity keeps your place; a new price or more quantity goes to the back.</p>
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
          </Panel>
        </div>

        <div className="col">
          <Panel title="Trade prices">
            <PriceChart trades={view.trades} />
          </Panel>
          <Panel title="Trades">
            <TradesTape trades={view.trades} rows={8} />
          </Panel>
          <Panel title="Positions" aside={<span className="muted small">FIFO, ticks × lots</span>}>
            <Positions rows={view.positions} me={trader} />
          </Panel>
          <Panel title="State hash" aside={<span className="muted small">seq {view.lastSeq}</span>}>
            <Hash value={view.hash} />
            <ul className="checkpoints">
              {view.checkpoints.slice(-5).map((c) => {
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
                  {h.owner !== "sample" && <span className="tag">{h.owner}</span>}
                </li>
              ))}
            </ol>
          </Panel>
        </div>
      </div>
    </div>
  );
}
