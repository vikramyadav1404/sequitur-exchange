import { useEffect, useMemo, useRef, useState } from "react";
import { UNDOABLE, type Undoable } from "../../../src/sim/brokenDisk.js";
import { planFor, showSettings, type SimPlan, type SimStep } from "../../../src/sim/plan.js";
import { Icon, Panel, Stat } from "../components/Bits.js";
import { describeStep, exampleSeed, ifRestarted, lookAt, runPlan, shorten, STEPS, trySeed, type Recovery, type RecordState, type SnapshotFile, type Undo } from "../exchange/crashTest.js";

const MANY = 200;

const WHY: Record<Undoable, string> = {
  B4: "Recovery renames a snapshot that is ahead of the log. Without that step the snapshot looks right again as soon as the log has grown back to the same length, but it belongs to other events. (Today a snapshot also says to which log it belongs. That second check is off here, too.)",
  B5: "After a restart, some of the records that recovery reads may only be in the operating system's cache. If it does not make them durable, the next power cut takes back events that were already confirmed.",
  B6: "In a power cut a new file can lose its name until its directory is fsynced. Without that step the whole log can disappear.",
};

const RECORD_TEXT: Record<RecordState, string> = { synced: "on the disk", cached: "only in the cache", damaged: "damaged", after: "after the damage" };
const SNAPSHOT_TEXT: Record<SnapshotFile["state"], string> = { usable: "usable", other: "looks usable, but holds other events", ahead: "ahead of the log", damaged: "damaged", stale: "set aside" };

const MARK: Partial<Record<SimStep["kind"], string>> = { crash: "cut", failFsync: "fsync", flip: "flip", restart: "restart" };

type Batch = { readonly done: number; readonly failed: readonly number[] };

export function CrashTest() {
  const [undo, setUndo] = useState<Undo>("none");
  const [seedText, setSeedText] = useState(String(exampleSeed("none")));
  const [run, setRun] = useState(() => runPlan(planFor(exampleSeed("none"), STEPS), "none"));
  const [at, setAt] = useState(run.frames.length - 1);
  const [playing, setPlaying] = useState(false);
  const [batch, setBatch] = useState<Batch | undefined>();
  const timer = useRef<number | undefined>(undefined);

  const { plan, frames, failure, stats } = run;
  const short = plan.steps.length < STEPS;
  const last = frames.length - 1;
  const frame = frames[at];

  const show = (next: SimPlan, how: Undo) => {
    const r = runPlan(next, how);
    setRun(r);
    setAt(r.frames.length - 1);
    setPlaying(false);
  };
  const showSeed = (seed: number, how: Undo = undo) => {
    setSeedText(String(seed));
    show(planFor(seed, STEPS), how);
  };
  const stopBatch = () => {
    window.clearTimeout(timer.current);
    setBatch(undefined);
  };
  const changeUndo = (how: Undo) => {
    stopBatch();
    setUndo(how);
    showSeed(exampleSeed(how), how);
  };

  /** Many seeds, a few at a time so the page stays usable. */
  const checkMany = () => {
    window.clearTimeout(timer.current);
    let seed = 1;
    const failed: number[] = [];
    const some = () => {
      for (const until = performance.now() + 25; seed <= MANY && performance.now() < until; seed++) {
        if (trySeed(seed, undo).failure !== undefined) failed.push(seed);
      }
      setBatch({ done: seed - 1, failed: [...failed] });
      if (seed <= MANY) timer.current = window.setTimeout(some);
    };
    some();
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    if (!playing) return;
    if (at >= last) {
      setPlaying(false);
      return;
    }
    const t = window.setTimeout(() => setAt((i) => Math.min(last, i + 1)), frames.length <= 12 ? 1300 : 260);
    return () => window.clearTimeout(t);
  }, [playing, at, last, frames.length]);

  const seed = Number(seedText);
  const seedOk = seedText.trim() !== "" && Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff;
  const failedHere = failure !== undefined && at === last;

  return (
    <div className="page">
      <section className="panel replay-bar" aria-label="Run controls">
        <div className="replay-buttons">
          <button type="button" className="icon-btn" aria-label="Step back" onClick={() => setAt((i) => Math.max(0, i - 1))} disabled={at === 0}>
            {Icon.back}
          </button>
          <button
            type="button"
            className="icon-btn primary"
            aria-label={playing ? "Pause" : "Play"}
            onClick={() => {
              if (!playing && at >= last) setAt(0);
              setPlaying((p) => !p);
            }}
          >
            {playing ? Icon.pause : Icon.play}
          </button>
          <button type="button" className="icon-btn" aria-label="Step forward" onClick={() => setAt((i) => Math.min(last, i + 1))} disabled={at >= last}>
            {Icon.forward}
          </button>
        </div>
        <div className="replay-track">
          <label className="sr-only" htmlFor="step-slider">
            Step
          </label>
          <input
            id="step-slider"
            type="range"
            min={0}
            max={last}
            value={at}
            onChange={(e) => {
              setPlaying(false);
              setAt(Number(e.target.value));
            }}
          />
          <div className="track-marks" aria-hidden="true">
            {frames.map((f, i) => {
              const mark = f.step === undefined ? "restart" : MARK[f.step.kind];
              return mark === undefined ? null : <span key={i} className={`mark-${mark}`} style={{ left: `${(i / Math.max(1, last)) * 100}%` }} />;
            })}
          </div>
          <div className="legend">
            <span className="mark-cut">power cut</span>
            <span className="mark-fsync">failed fsync</span>
            <span className="mark-flip">flipped bit</span>
            <span className="mark-restart">restart</span>
          </div>
        </div>
        <div className="replay-seq">
          step <strong>{at + 1}</strong> <span className="muted">/ {frames.length}</span>
        </div>
      </section>

      <div className="stats">
        <Stat label="Events" value={stats.events} />
        <Stat label="Power cuts" value={stats.powerCuts} />
        <Stat label="Failed fsyncs" value={stats.fsyncFailures} />
        <Stat label="Flipped bits" value={stats.bitFlips} />
        <Stat label="Restarts checked" value={stats.recoveries} />
        <Stat label="Promises" value={failure === undefined ? "all kept" : `broken at ${failure.step}`} tone={failure === undefined ? "ok" : "bad"} />
      </div>

      <div className="grid-3">
        <div className="col">
          <Panel title="Choose a run">
            <form
              className="ticket"
              onSubmit={(e) => {
                e.preventDefault();
                if (seedOk) showSeed(seed);
              }}
            >
              <p className="muted">One number, the seed, decides every order and every fault. The same seed always gives the same run.</p>
              <div className="ticket-fields">
                <label className="field">
                  <span>Seed</span>
                  <input inputMode="numeric" value={seedText} onChange={(e) => setSeedText(e.target.value)} aria-invalid={!seedOk} />
                </label>
                <button type="submit" className="btn primary field-btn" disabled={!seedOk}>
                  Run
                </button>
              </div>
              <button type="button" className="btn ghost small" onClick={() => showSeed(seedOk ? seed + 1 : 1)}>
                Next seed
              </button>
              <label className="field">
                <span>Undo a fix in recovery</span>
                <select value={undo} onChange={(e) => changeUndo(e.target.value as Undo)}>
                  <option value="none">None: recovery as it is</option>
                  {Object.entries(UNDOABLE).map(([bug, { step }]) => (
                    <option key={bug} value={bug}>
                      {bug}: do not {step}
                    </option>
                  ))}
                </select>
              </label>
              {undo !== "none" && <p className="hint">{WHY[undo]}</p>}
              <button type="button" className="btn ghost small" onClick={checkMany} disabled={batch !== undefined && batch.done < MANY}>
                Check seeds 1 to {MANY}
              </button>
            </form>
            {batch !== undefined && (
              <div className="batch" role="status">
                <progress max={MANY} value={batch.done} />
                <p className={batch.failed.length === 0 ? "ok-text" : "bad-text"}>
                  {batch.failed.length === 0
                    ? `${batch.done} of ${MANY} seeds: every promise kept`
                    : `${batch.failed.length} of ${batch.done} seeds break a promise`}
                </p>
                {batch.failed.length > 0 && (
                  <div className="file-row">
                    {batch.failed.slice(0, 6).map((s) => (
                      <button key={s} type="button" className="btn ghost small" onClick={() => showSeed(s)}>
                        seed {s}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Panel>
          {failure !== undefined && (
            <Panel title={short ? "The shortest list that still fails" : "Make it easy to read"}>
              {short ? (
                <>
                  <ol className="events short-list">
                    {plan.steps.map((s, i) => (
                      <li key={i} className={i === at ? "current" : undefined}>
                        <span className="muted mono">{i + 1}</span>
                        <span className="mono">{describeStep(s)}</span>
                      </li>
                    ))}
                  </ol>
                  <p className="muted small">Without any one of these steps nothing goes wrong. Press play to watch them.</p>
                  <button type="button" className="btn ghost small" onClick={() => showSeed(plan.seed)}>
                    Back to all {STEPS} steps
                  </button>
                </>
              ) : (
                <>
                  <p className="muted">The simulator drops steps as long as the run still fails in the same way.</p>
                  <button
                    type="button"
                    className="btn primary small"
                    onClick={() => {
                      show(shorten(plan, undo), undo);
                      setAt(0);
                    }}
                  >
                    Shorten {plan.steps.length} steps
                  </button>
                </>
              )}
            </Panel>
          )}
        </div>

        <div className="col">
          {frame !== undefined && <StepPanel number={at + 1} step={frame.step} notes={frame.notes} />}
          {frame !== undefined && <DiskPanel disk={frame.disk} wrong={failedHere} />}
        </div>

        <div className="col">
          <Panel title="Steps around here" aside={<span className="muted small">seed {plan.seed}</span>}>
            <ol className="events">
              {frames.slice(Math.max(0, at - 4), at + 4).map((f, i) => {
                const n = Math.max(0, at - 4) + i;
                return (
                  <li key={n} className={n === at ? "current" : n > at ? "future" : undefined}>
                    <span className="muted mono">{n + 1}</span>
                    <span className="mono">{describeStep(f.step)}</span>
                  </li>
                );
              })}
            </ol>
          </Panel>
          <Panel title="What is checked">
            <p className="muted small mono">{showSettings(plan)}</p>
            <ul className="promises">
              <li>Every answer is the same as that of a plain engine in memory, which gets the same events.</li>
              <li>After a restart the state is the one after some first part of the events, and the log holds exactly that part.</li>
              <li>No confirmed event is missing, except the few that the durability policy allows a power cut to take.</li>
              <li>After a failed fsync the exchange refuses everything until it is restarted.</li>
              <li>A log with a damaged record is refused, and nothing in it changes. Every other log is opened.</li>
              <li>What a start cuts off the log is in a file next to it, also after the next power cut.</li>
            </ul>
          </Panel>
        </div>
      </div>
    </div>
  );
}

function StepPanel({ number, step, notes }: { number: number; step: SimStep | undefined; notes: readonly string[] }) {
  const violation = notes.find((n) => n.startsWith("VIOLATION: "));
  return (
    <Panel title={`Step ${number}`}>
      <p className="mono">{describeStep(step)}</p>
      <ul className="outputs notes">
        {notes
          .filter((n) => n !== violation)
          .map((n, i) => (
            <li key={i} className={/^(fsync failed|skipped|.*log cut)/.test(n) ? "out-cancelled" : /^recovered|^wrote/.test(n) ? "out-fill" : undefined}>
              <span className="out-dot" aria-hidden="true" />
              <span>{n}</span>
            </li>
          ))}
        {notes.length === 0 && <li>Nothing to see yet: it takes effect later.</li>}
      </ul>
      {violation !== undefined && (
        <div className="verdict bad violation" role="alert">
          {Icon.cross}
          <span>{violation.slice("VIOLATION: ".length)}</span>
        </div>
      )}
    </Panel>
  );
}

function DiskPanel({ disk, wrong }: { disk: Parameters<typeof lookAt>[0]; wrong: boolean }) {
  const view = useMemo(() => ({ ...lookAt(disk), restart: ifRestarted(disk, false), cut: ifRestarted(disk, true) }), [disk]);
  const { records, snapshots, cuts, restart, cut } = view;
  return (
    <>
      <Panel title="On the disk" aside={<span className="muted small">log: {records.length} record(s)</span>}>
        <div className="cells" role="img" aria-label={`Log records: ${records.map((r) => RECORD_TEXT[r]).join(", ") || "none"}`}>
          {records.map((r, i) => (
            <span key={i} className={`cell ${r}`} title={`record ${i + 1}: ${RECORD_TEXT[r]}`} />
          ))}
          {records.length === 0 && <span className="muted small">the log is empty</span>}
        </div>
        <div className="legend cells-legend">
          {(["synced", "cached", "damaged", "after"] as const).map((r) => (
            <span key={r} className={`cell-${r}`}>
              {RECORD_TEXT[r]}
            </span>
          ))}
        </div>
        <ul className="snapshots">
          {snapshots.map((s, i) => (
            <li key={`${s.seq}${s.state}${i}`} className={s.state}>
              <span className="mono">snapshot {s.seq}</span>
              <span>{SNAPSHOT_TEXT[s.state]}</span>
            </li>
          ))}
          {snapshots.length === 0 && <li className="muted">no snapshots</li>}
          {cuts.map((c) => (
            <li key={c.name} className="stale" title={c.name}>
              <span className="mono">{c.characters} characters</span>
              <span>cut off the log, kept</span>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title="What recovery would bring back now">
        <RecoveryRow label="after a restart" r={restart} />
        <RecoveryRow label="after a power cut" r={cut} />
        {!restart.same && (
          <div className="versus">
            <span className="muted">the exchange has</span>
            <span className="mono bad-text">{restart.got}</span>
            <span className="muted">the log says</span>
            <span className="mono ok-text">{restart.want}</span>
          </div>
        )}
        {wrong && restart.same && <p className="hint">The recovered state fits this log. What is wrong is that confirmed events are not in it any more.</p>}
      </Panel>
    </>
  );
}

function RecoveryRow({ label, r }: { label: string; r: Recovery }) {
  const from = r.snapshot === undefined ? "all replayed from the log" : `from snapshot ${r.snapshot}, then ${r.replayed} replayed`;
  return (
    <div className={`recovery ${r.same && !r.refused ? "ok" : "bad"}`}>
      {r.same && !r.refused ? Icon.check : Icon.cross}
      <span className="mono">
        {r.refused ? "refused" : `${r.events} event(s)`} <span className="muted">{label}</span>
        {r.refused && <span className="muted small block">the log is damaged; if the loss is accepted: {r.events} event(s)</span>}
        <span className="muted small block">{r.events === 0 ? "an empty exchange" : from}</span>
      </span>
    </div>
  );
}
