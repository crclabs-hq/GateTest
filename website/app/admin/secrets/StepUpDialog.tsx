"use client";

/**
 * Step-up dialog: confirm it is you. Two proofs: the admin password, or an
 * authenticator or recovery code. A recent sign-in does not count (a stolen
 * fresh session must not step up), so an admin types a factor once per 15
 * minutes. The caller retries the original action once on success. Limits (5 failures / 10 minutes, a 24 hour lock) are the
 * server's; the answer is worded in errors.ts.
 */

import { useEffect, useId, useState } from "react";
import { Modal } from "./Modal";
import { stepUp } from "./api";
import { messageFor } from "./errors";

type Mode = "password" | "code";

export function StepUpDialog({
  onClose,
  onSuccess,
  purpose = "change or reveal a secret",
}: {
  onClose: () => void;
  onSuccess: (freshUntil: string) => void;
  /** What the proof unlocks, in the dialog's sentence ("Needs proof it is you to ..."). */
  purpose?: string;
}) {
  const titleId = useId();
  const pwId = useId();
  const codeId = useId();
  const [mode, setMode] = useState<Mode>("password");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () => () => {
      setPassword("");
      setCode("");
    },
    [],
  );

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const typed = mode === "password" ? password : code;
    if (busy || typed.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const r = await stepUp(mode === "password" ? { password: typed } : { code: typed });
      setPassword("");
      setCode("");
      onSuccess(r.freshUntil);
    } catch (err) {
      setPassword("");
      setCode("");
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  const isPassword = mode === "password";
  return (
    <Modal labelledBy={titleId} onClose={onClose}>
      <form className="gs-dialog-body" onSubmit={onSubmit}>
        <h2 id={titleId}>Confirm it is you</h2>
        <p>
          To {purpose}, confirm it is you: your admin password, or an authenticator or recovery code. A
          It stays fresh for 15 minutes.
        </p>
        {isPassword ? (
          <label className="gs-field" htmlFor={pwId}>
            Admin password
            <input
              id={pwId}
              className="gs-input"
              type="password"
              autoComplete="current-password"
              spellCheck={false}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              data-autofocus
            />
          </label>
        ) : (
          <label className="gs-field" htmlFor={codeId}>
            Authenticator or recovery code
            <input
              id={codeId}
              className="gs-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              data-autofocus
            />
          </label>
        )}
        <p className="gs-small">
          <button
            type="button"
            className="gs-btn small"
            onClick={() => {
              setMode(isPassword ? "code" : "password");
              setPassword("");
              setCode("");
              setError(null);
            }}
          >
            {isPassword ? "Use a code instead" : "Use my password instead"}
          </button>
        </p>
        {error ? (
          <p className="gs-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="gs-dialog-foot">
          <button type="button" className="gs-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="gs-btn primary" disabled={busy || (isPassword ? password : code).length === 0}>
            {busy ? "Checking…" : "Continue"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
