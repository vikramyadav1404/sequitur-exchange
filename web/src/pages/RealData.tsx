import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Icon, Panel, Stat } from "../components/Bits.js";
import { clock, Comparison, describeMessage, dollars, EXAMPLE, withOneShareMore, type Files, type Pair } from "../exchange/realData.js";

const SAMPLES = "https://php.lobsterdata.com/info/DataSamples.php";

export function RealData() {
  const [files, setFiles] = useState<Files>(EXAMPLE);
  const [changedRow, setChangedRow] = useState<number | undefined>();
  const [current, setCurrent] = useState(() => new Comparison(EXAMPLE));
  const [playing, setPlaying] = useState(false);
  const [done, setDone] = useState(false);
  const [, redraw] = useState(0); // `current` changes in place
  const [picked, setPicked] = useState<{ messages?: File; books?: File }>({});
  const [loading, setLoading] = useState(false);
  const frame = useRef(0);

  const start = (next: Files, play: boolean) => {
    setCurrent(new Comparison(next));
    setDone(false);
    setPlaying(play);
  };
  const advance = (count: number) => {
    if (!current.advance(count)) {
      setPlaying(false);
      setDone(true);
    }
    redraw((n) => n + 1);
  };

  // A short file is shown row by row, a whole day in about a quarter of a minute.
  const big = current.total > 500;
  useEffect(() => {
    if (!playing) return;
    if (big) {
      const tick = () => {
        advance(Math.ceil(current.total / 900));
        frame.current = window.requestAnimationFrame(tick);
      };
      frame.current = window.requestAnimationFrame(tick);
      return () => window.cancelAnimationFrame(frame.current);
    }
    const t = window.setInterval(() => advance(1), 700);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, current]);

  const change = (on: boolean) => {
    const c = on ? withOneShareMore(files) : undefined;
    setChangedRow(c?.row);
    start(c?.files ?? files, true);
  };

  const load = async (next: { messages?: File; books?: File }) => {
    setPicked(next);
    if (next.messages === undefined || next.books === undefined) return;
    setLoading(true);
    const [messages, books] = await Promise.all([next.messages.text(), next.books.text()]);
    const f = { name: next.messages.name, messages, books };
    setLoading(false);
    setFiles(f);
    setChangedRow(undefined);
    start(f, true);
  };
  const pick = (kind: "messages" | "books") => (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file !== undefined) void load({ ...picked, [kind]: file });
  };

  const report = current.report();
  const { message } = current;
  const skipped = [...report.skipped];
  const { check } = current;
  const executions = check.same + check.different + check.notCompared;
  const bad = report.mismatch !== undefined;

  return (
    <div className="page">
      <section className="panel replay-bar" aria-label="Comparison controls">
        <div className="replay-buttons">
          <button type="button" className="icon-btn" aria-label="Start again" onClick={() => start(changedRow === undefined ? files : (withOneShareMore(files)?.files ?? files), false)}>
            {Icon.back}
          </button>
          <button
            type="button"
            className="icon-btn primary"
            aria-label={playing ? "Pause" : "Play"}
            onClick={() => {
              if (done) start(changedRow === undefined ? files : (withOneShareMore(files)?.files ?? files), true);
              else setPlaying((p) => !p);
            }}
          >
            {playing ? Icon.pause : Icon.play}
          </button>
          <button type="button" className="icon-btn" aria-label="Next row" onClick={() => advance(1)} disabled={playing || done}>
            {Icon.forward}
          </button>
        </div>
        <div className="replay-track">
          <progress max={current.total} value={report.rows} aria-label="Rows compared" />
          <div className="track-labels">
            <span>{files.name}</span>
            <span>{message === undefined ? "" : clock(message.timeNs)}</span>
          </div>
        </div>
        <div className="replay-seq">
          row <strong>{report.rows.toLocaleString("en")}</strong> <span className="muted">/ {current.total.toLocaleString("en")}</span>
        </div>
      </section>

      <div className="stats">
        <Stat label="Rows applied" value={report.applied.toLocaleString("en")} />
        <Stat label="Rows skipped" value={(report.rows - report.applied).toLocaleString("en")} />
        <Stat label="Same order filled" value={`${check.same.toLocaleString("en")} / ${executions.toLocaleString("en")}`} />
        <Stat label="Both books" value={bad ? `differ at row ${report.rows.toLocaleString("en")}` : done ? "equal on every row" : "equal so far"} tone={bad ? "bad" : "ok"} />
      </div>

      <div className="grid-3">
        <div className="col wide">
          <Panel title="Our rebuilt book against the published one" aside={<span className="muted small">best {current.depth} prices a side</span>}>
            <Books asks={current.pairs("asks")} bids={current.pairs("bids")} />
          </Panel>
        </div>

        <div className="col">
          <Panel title={`Row ${report.rows.toLocaleString("en")}`} aside={message === undefined ? undefined : <span className="muted small mono">{clock(message.timeNs)}</span>}>
            <p className="mono">{describeMessage(message)}</p>
            <div className={`verdict ${bad ? "bad" : "ok"}`} role="status">
              {bad ? Icon.cross : Icon.check}
              <span>{bad ? `First difference at ${report.mismatch}` : done ? `Equal after every one of ${report.rows.toLocaleString("en")} rows` : `Equal after ${report.rows.toLocaleString("en")} row(s)`}</span>
            </div>
            <label className="toggle">
              <input type="checkbox" checked={changedRow !== undefined} onChange={(e) => change(e.target.checked)} />
              <span>
                Add one share to one order
                <span className="muted small block">{changedRow === undefined ? "The comparison should stop at exactly that row." : `Changed in row ${changedRow.toLocaleString("en")}.`}</span>
              </span>
            </label>
          </Panel>
          <Panel title="Rows that change nothing">
            <table className="table">
              <tbody>
                {skipped.map(([reason, n]) => (
                  <tr key={reason}>
                    <td>{n.toLocaleString("en")}</td>
                    <td className="muted reason">{reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {report.problems.slice(0, 3).map((p) => (
              <p key={p} className="field-error">
                {p}
              </p>
            ))}
          </Panel>
        </div>

        <div className="col">
          <Panel title="Would our engine have filled the same orders?">
            <p className="muted">
              Every trade in the file is also sent to our own order book. It picks a resting order by price and time, and that choice is compared with the recorded one.
            </p>
            <table className="table">
              <tbody>
                <tr>
                  <td>{check.same.toLocaleString("en")}</td>
                  <td className="muted reason">the same order</td>
                </tr>
                <tr>
                  <td>{check.different.toLocaleString("en")}</td>
                  <td className="muted reason">another order{check.differentUnknown > 0 ? `, ${check.differentUnknown} of them where the file does not show the queue` : ""}</td>
                </tr>
              </tbody>
            </table>
          </Panel>
          <Panel title="Load a real day">
            <p className="muted">
              Get a free sample from the{" "}
              <a href={SAMPLES} target="_blank" rel="noreferrer">
                LOBSTER website
              </a>{" "}
              and choose its two files. They are read in this tab only.
            </p>
            <div className="file-row">
              <label className={`btn small file ${picked.messages === undefined ? "ghost" : "chosen"}`}>
                Message file
                <input type="file" accept=".csv" onChange={pick("messages")} />
              </label>
              <label className={`btn small file ${picked.books === undefined ? "ghost" : "chosen"}`}>
                Orderbook file
                <input type="file" accept=".csv" onChange={pick("books")} />
              </label>
            </div>
            {loading && <p className="hint">Reading the files...</p>}
            {files !== EXAMPLE && (
              <button
                type="button"
                className="btn small ghost"
                onClick={() => {
                  setFiles(EXAMPLE);
                  setPicked({});
                  setChangedRow(undefined);
                  start(EXAMPLE, false);
                }}
              >
                Back to the example
              </button>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}

function Books({ asks, bids }: { asks: readonly Pair[]; bids: readonly Pair[] }) {
  const max = Math.max(1, ...asks.concat(bids).map((p) => Math.max(p.rebuilt ?? 0, p.published ?? 0)));
  const row = (side: "ask" | "bid") => (p: Pair) => {
    const same = p.rebuilt === p.published;
    return (
      <tr key={`${side}${p.price}`} className={same ? undefined : "row-bad"}>
        <td className={`${side}-text`}>{dollars(p.price)}</td>
        <td className="bar-cell" aria-hidden="true">
          <span className={side} style={{ width: `${Math.max(2, Math.round(((p.published ?? 0) / max) * 100))}%` }} />
        </td>
        <td className="num">{p.rebuilt?.toLocaleString("en") ?? "–"}</td>
        <td className="num">{p.published?.toLocaleString("en") ?? "–"}</td>
        <td className={same ? "ok-text num" : "bad-text num"}>{same ? Icon.check : Icon.cross}</td>
      </tr>
    );
  };
  return (
    <table className="table books">
      <thead>
        <tr>
          <th scope="col">Price $</th>
          <th scope="col">
            <span className="sr-only">Size</span>
          </th>
          <th scope="col" className="num">
            Ours
          </th>
          <th scope="col" className="num">
            File
          </th>
          <th scope="col">
            <span className="sr-only">Equal</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {[...asks].reverse().map(row("ask"))}
        <tr className="spread-row">
          <td colSpan={5}>{asks[0] !== undefined && bids[0] !== undefined ? `spread ${dollars(asks[0].price - bids[0].price)}` : "one side is empty"}</td>
        </tr>
        {bids.map(row("bid"))}
      </tbody>
    </table>
  );
}
