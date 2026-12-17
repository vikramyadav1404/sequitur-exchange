import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import { aggregateL2 } from "../../../src/marketdata/feed.js";
import { parseLog } from "../../../src/log/eventLog.js";
import { stateHash, type Checkpoint } from "../../../src/replay/replay.js";
import type { SequencedEvent } from "../../../src/domain/types.js";
import { Hash, Icon, OutputList, Panel, Stat } from "../components/Bits.js";
import { Ladder, type LevelKey } from "../components/Ladder.js";
import { Queue } from "../components/Queue.js";
import { describeCommand, parseCheckpoints, replayTo, tamper, verify } from "../exchange/session.js";

type Props = {
  readonly sampleEvents: readonly SequencedEvent[];
  readonly sampleCheckpoints: readonly Checkpoint[];
};

const TAMPER_SEQ = 42;

export function Replay({ sampleEvents, sampleCheckpoints }: Props) {
  const [source, setSource] = useState<{ name: string; events: readonly SequencedEvent[]; checkpoints: readonly Checkpoint[] }>({
    name: "examples/sample.ndjson",
    events: sampleEvents,
    checkpoints: sampleCheckpoints,
  });
  const [tampered, setTampered] = useState(false);
  const [seq, setSeq] = useState(source.events.length);
  const [playing, setPlaying] = useState(false);
  const [level, setLevel] = useState<LevelKey | undefined>();
  const [loadErrors, setLoadErrors] = useState<string[]>([]);

  const events = useMemo(() => (tampered ? tamper(source.events, TAMPER_SEQ) : source.events), [source, tampered]);
  const total = events.length;

  const at = useMemo(() => {
    const r = replayTo(events, seq);
    return { state: r.state, outputs: r.outputs[r.outputs.length - 1] ?? [], hash: stateHash(r.state), snapshot: r.state.book.snapshot() };
  }, [events, seq]);
  const check = useMemo(() => verify(events, source.checkpoints), [events, source.checkpoints]);

  useEffect(() => {
    if (!playing) return;
    if (seq >= total) {
      setPlaying(false);
      return;
    }
    const t = window.setTimeout(() => setSeq((s) => Math.min(total, s + 1)), 120);
    return () => window.clearTimeout(t);
  }, [playing, seq, total]);

  const current = seq > 0 ? events[seq - 1] : undefined;
  const l2 = aggregateL2(at.snapshot);
  const passed = check.rows.filter((r) => r.actual === r.expected).length;

  const loadFile = async (e: ChangeEvent<HTMLInputElement>, kind: "log" | "checkpoints") => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const text = await file.text();
    if (kind === "log") {
      const r = parseLog(text);
      if (!r.ok) {
        setLoadErrors(r.error.slice(0, 6));
        return;
      }
      setLoadErrors([]);
      setTampered(false);
      setSource({ name: file.name, events: r.value, checkpoints: [] });
      setSeq(r.value.length);
    } else {
      const r = parseCheckpoints(text);
      if (!r.ok) {
        setLoadErrors(r.error.slice(0, 6));
        return;
      }
      setLoadErrors([]);
      setSource((s) => ({ ...s, checkpoints: r.value }));
    }
  };

  return (
    <div className="page">
      <section className="panel replay-bar" aria-label="Replay controls">
        <div className="replay-buttons">
          <button type="button" className="icon-btn" aria-label="Step back" onClick={() => setSeq((s) => Math.max(0, s - 1))} disabled={seq === 0}>
            {Icon.back}
          </button>
          <button
            type="button"
            className="icon-btn primary"
            aria-label={playing ? "Pause" : "Play"}
            onClick={() => {
              if (!playing && seq >= total) setSeq(0);
              setPlaying((p) => !p);
            }}
          >
            {playing ? Icon.pause : Icon.play}
          </button>
          <button type="button" className="icon-btn" aria-label="Step forward" onClick={() => setSeq((s) => Math.min(total, s + 1))} disabled={seq >= total}>
            {Icon.forward}
          </button>
        </div>
        <div className="replay-track">
          <label className="sr-only" htmlFor="seq-slider">
            Replay position
          </label>
          <input
            id="seq-slider"
            type="range"
            min={0}
            max={total}
            value={seq}
            onChange={(e) => {
              setPlaying(false);
              setSeq(Number(e.target.value));
            }}
          />
          <div className="track-marks" aria-hidden="true">
            {check.rows.map((r) => (
              <span key={r.seq} className={r.actual === r.expected ? "ok" : "bad"} style={{ left: `${(r.seq / Math.max(1, total)) * 100}%` }} />
            ))}
          </div>
          <div className="track-labels">
            <span>seq 0</span>
            <span>{source.name}</span>
            <span>seq {total}</span>
          </div>
        </div>
        <div className="replay-seq">
          seq <strong>{seq}</strong> <span className="muted">/ {total}</span>
        </div>
      </section>

      <div className="stats">
        <Stat label="Best bid" value={l2.bids[0]?.[0] ?? "–"} tone="bid" />
        <Stat label="Best ask" value={l2.asks[0]?.[0] ?? "–"} tone="ask" />
        <Stat label="Resting orders" value={at.snapshot.bids.concat(at.snapshot.asks).reduce((n, l) => n + l.orders.length, 0)} />
        <Stat
          label="Checkpoints"
          value={source.checkpoints.length === 0 ? "none loaded" : `${passed} / ${check.rows.length} match`}
          tone={source.checkpoints.length > 0 && passed === check.rows.length ? "ok" : undefined}
        />
      </div>

      <div className="grid-3">
        <div className="col">
          <Panel title={`Order book at seq ${seq}`}>
            <Ladder book={l2} selected={level} onSelect={setLevel} />
          </Panel>
          <Panel title={level ? `Queue at ${level.side === "Buy" ? "bid" : "ask"} ${level.price}` : "Queue"}>
            <Queue snapshot={at.snapshot} level={level} />
          </Panel>
        </div>

        <div className="col">
          <Panel title={current ? `Event ${current.seq}` : "Before the first event"}>
            {current ? (
              <>
                <p className="mono">{describeCommand(current.command)}</p>
                <OutputList outputs={at.outputs} />
              </>
            ) : (
              <p className="muted">Empty book. Press play or drag the slider.</p>
            )}
          </Panel>
          <Panel title="State hash" aside={<span className="muted small">seq {seq}</span>}>
            <Hash value={at.hash} />
            <p className="muted small">SHA-256 of the canonical book: levels, FIFO order, and every id ever used. Timestamps are not part of it.</p>
          </Panel>
          <Panel title="Events around here">
            <ol className="events">
              {events.slice(Math.max(0, seq - 4), Math.min(total, seq + 3)).map((e) => (
                <li key={e.seq} className={e.seq === seq ? "current" : e.seq > seq ? "future" : undefined}>
                  <span className="muted mono">{e.seq}</span>
                  <span className="mono">{describeCommand(e.command)}</span>
                  {tampered && e.seq === TAMPER_SEQ && <span className="tag warn">changed</span>}
                </li>
              ))}
            </ol>
          </Panel>
        </div>

        <div className="col">
          <Panel title="Verify against checkpoints">
            {source.checkpoints.length === 0 ? (
              <p className="muted">This log has no checkpoint file. Load one to verify it.</p>
            ) : (
              <>
                <div className={`verdict ${check.mismatch === undefined ? "ok" : "bad"}`} role="status">
                  {check.mismatch === undefined ? Icon.check : Icon.cross}
                  <span>{check.mismatch === undefined ? `verify OK: all ${check.rows.length} checkpoints match` : check.mismatch.split("\n")[0]}</span>
                </div>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Seq</th>
                      <th scope="col">Expected</th>
                      <th scope="col">Replayed</th>
                      <th scope="col">
                        <span className="sr-only">Result</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {check.rows.map((r) => {
                      const good = r.actual === r.expected;
                      return (
                        <tr key={r.seq} className={good ? undefined : "row-bad"}>
                          <td>{r.seq}</td>
                          <td className="mono">{r.expected.slice(0, 10)}…</td>
                          <td className="mono">{r.actual ? `${r.actual.slice(0, 10)}…` : "missing"}</td>
                          <td className={good ? "ok-text" : "bad-text"}>{good ? Icon.check : Icon.cross}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </>
            )}
            {source.name === "examples/sample.ndjson" && (
              <label className="toggle">
                <input type="checkbox" checked={tampered} onChange={(e) => setTampered(e.target.checked)} />
                <span>
                  Change event {TAMPER_SEQ} by one lot and verify again
                  <span className="muted small block">Verify should fail at the first checkpoint after it.</span>
                </span>
              </label>
            )}
          </Panel>

          <Panel title="Load your own log">
            <div className="file-row">
              <label className="btn ghost small file">
                Event log (.ndjson)
                <input type="file" accept=".ndjson,.jsonl,.txt" onChange={(e) => void loadFile(e, "log")} />
              </label>
              <label className="btn ghost small file">
                Checkpoints
                <input type="file" accept=".ndjson,.jsonl,.txt" onChange={(e) => void loadFile(e, "checkpoints")} />
              </label>
            </div>
            <p className="muted small">
              Make one with <code>npm run simulate -- --out my.ndjson --every 25 --checkpoints-out my.checkpoints.ndjson</code>. Files are read in this tab only, by the same parser the CLI uses.
            </p>
            {loadErrors.length > 0 && (
              <ul className="load-errors" role="alert">
                {loadErrors.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            )}
            {source.name !== "examples/sample.ndjson" && (
              <button
                type="button"
                className="btn small ghost"
                onClick={() => {
                  setSource({ name: "examples/sample.ndjson", events: sampleEvents, checkpoints: sampleCheckpoints });
                  setSeq(sampleEvents.length);
                }}
              >
                Back to the sample log
              </button>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
