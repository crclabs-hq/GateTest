"use client";

import { useId, useState } from "react";
import { ModalDialog } from "./ModalDialog";
import { verifyCode, verifyPasskey, type Binding, type StepUpOutcome } from "./stepup-client";

interface StepUpPromptProps extends Binding {
  open: boolean;
  /** What the operator is about to do, in words. */
  label: string;
  onVerified: () => void;
  onCancel: () => void;
}

type Mode = "passkey" | "totp" | "recovery";

/** UI only: collects a factor and asks the server to verify it. Passkey first, then TOTP, then a recovery code. */
export function StepUpPrompt({ open, label, action, inputSha256, onVerified, onCancel }: StepUpPromptProps) {
  const [mode, setMode] = useState<Mode>("passkey");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const id = useId();
  const binding = { action, inputSha256 };

  const settle = (r: StepUpOutcome) => {
    setBusy(false);
    if (r.state === "granted") {
      setCode("");
      setNote(null);
      onVerified();
    } else if (r.state === "no_passkey") {
      setMode("totp");
      setNote("No passkey is enrolled for this account. Use an authenticator code.");
    } else {
      setNote(r.message);
    }
  };

  const run = async (go: () => Promise<StepUpOutcome>) => {
    setBusy(true);
    setNote(null);
    settle(await go());
  };

  return (
    <ModalDialog open={open} onClose={onCancel} labelledBy={`${id}-t`}>
      <h2 id={`${id}-t`}>Confirm it is you</h2>
      <p><strong>{label}</strong> needs a fresh step-up.</p>
      {mode === "passkey" ? (
        <div className="mc-actions" style={{ justifyContent: "flex-start" }}>
          <button type="button" className="mc-btn" data-tone="primary" disabled={busy} autoFocus onClick={() => run(() => verifyPasskey(binding))}>
            {busy ? "Waiting for your passkey" : "Use a passkey"}
          </button>
        </div>
      ) : (
        <label className="mc-field" htmlFor={`${id}-c`}>
          <span>{mode === "totp" ? "Authenticator code (6 digits)" : "Recovery code"}</span>
          <input
            id={`${id}-c`}
            className="mc-input mc-num"
            inputMode={mode === "totp" ? "numeric" : "text"}
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={(e) => setCode(mode === "totp" ? e.target.value.replace(/\D/g, "").slice(0, 6) : e.target.value)}
          />
        </label>
      )}
      {note ? <p role="alert">{note}</p> : null}
      <div className="mc-actions">
        {mode !== "passkey" ? (
          <button type="button" className="mc-btn" data-tone="primary" disabled={busy || code.trim() === "" || (mode === "totp" && code.length !== 6)} onClick={() => run(() => verifyCode(mode, code.trim(), binding))}>
            {busy ? "Verifying" : "Verify"}
          </button>
        ) : null}
        {mode !== "passkey" ? <button type="button" className="mc-link-btn" onClick={() => (setMode("passkey"), setCode(""), setNote(null))}>Use a passkey</button> : null}
        {mode !== "totp" ? <button type="button" className="mc-link-btn" onClick={() => (setMode("totp"), setCode(""), setNote(null))}>Use authenticator code</button> : null}
        {mode !== "recovery" ? <button type="button" className="mc-link-btn" onClick={() => (setMode("recovery"), setCode(""), setNote(null))}>Use a recovery code</button> : null}
        <button type="button" className="mc-btn" onClick={onCancel}>Cancel</button>
      </div>
    </ModalDialog>
  );
}
