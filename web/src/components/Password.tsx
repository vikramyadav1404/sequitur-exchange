import { useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import type { RemoteSession } from "../exchange/remote.js";

/** The button with which a trader sets his password, or another one (D95). */
export function Password({ session }: { readonly session: RemoteSession }) {
  useSyncExternalStore(session.subscribe, session.version);
  const dialog = useRef<HTMLDialogElement>(null);
  const [now, setNow] = useState("");
  const [next, setNext] = useState("");
  const [shows, setShows] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [state, setState] = useState<"open" | "sending" | "done">("open");
  const has = session.hasPassword;

  const close = () => {
    dialog.current?.close();
    setNow("");
    setNext("");
    setShows(false);
    setError(undefined);
    setState("open");
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setState("sending");
    const r = await session.setPassword(has ? now : undefined, next);
    setError(r.ok ? undefined : r.error);
    setState(r.ok ? "done" : "open");
  };

  return (
    <>
      <button type="button" className="btn small ghost" onClick={() => dialog.current?.showModal()}>
        {has ? "Change password" : "Set a password"}
      </button>
      <dialog ref={dialog} className="password" onClose={close} aria-label="Password">
        {state === "done" ? (
          <div className="password-form">
            <h2>Done</h2>
            <p className="muted">From now on you can sign in with your name and this password, on any computer. Every other browser with this name is signed out.</p>
            <button type="button" className="btn primary block" onClick={close}>
              Close
            </button>
          </div>
        ) : (
          <form className="password-form" onSubmit={submit}>
            <h2>{has ? "Change password" : "Set a password"}</h2>
            {!has && <p className="muted">Until now only this browser can prove that the name is yours. With a password you can come back on any computer.</p>}
            <input type="text" name="username" autoComplete="username" value={session.name} readOnly hidden />
            {has && (
              <label className="field">
                <span>Password that you have now</span>
                <input type={shows ? "text" : "password"} value={now} onChange={(e) => setNow(e.target.value)} autoComplete="current-password" required />
              </label>
            )}
            <label className="field">
              <span>New password, 15 characters or more</span>
              <input type={shows ? "text" : "password"} value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" required />
            </label>
            <label className="check">
              <input type="checkbox" checked={shows} onChange={(e) => setShows(e.target.checked)} />
              Show what I type
            </label>
            {error !== undefined && (
              <p className="field-error" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="btn primary block" disabled={state === "sending"}>
              {state === "sending" ? "One moment" : "Save"}
            </button>
            <button type="button" className="btn ghost block" onClick={close}>
              Back
            </button>
          </form>
        )}
      </dialog>
    </>
  );
}
