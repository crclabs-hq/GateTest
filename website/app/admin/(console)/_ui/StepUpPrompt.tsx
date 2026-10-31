"use client";

import { useId, useState } from "react";
import { ModalDialog } from "./ModalDialog";

/** The step-up endpoint family owned by the control API (another builder). */
export const STEPUP_VERIFY_URL = "/api/control/stepup/verify";

interface StepUpPromptProps {
  open: boolean;
  action: string;
  onVerified: () => void;
  onCancel: () => void;
}

type Phase = { kind: "idle" } | { kind: "busy" } | { kind: "error"; message: string };

/** UI only: collects a code and asks the server to verify it. Never decides anything itself. */
export function StepUpPrompt({ open, action, onVerified, onCancel }: StepUpPromptProps) {
  const [code, setCode] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const id = useId();

  const submit = async () => {
    setPhase({ kind: "busy" });
    try {
      const res = await fetch(STEPUP_VERIFY_URL, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "totp", code }),
      });
      if (!res.ok) {
        const why = res.status === 404 ? "NOT CHECKED: the step-up service is not reachable." : "Code rejected.";
        setPhase({ kind: "error", message: why });
        return;
      }
      setCode("");
      setPhase({ kind: "idle" });
      onVerified();
    } catch {
      setPhase({ kind: "error", message: "NOT CHECKED: the step-up service did not answer." });
    }
  };

  return (
    <ModalDialog open={open} onClose={onCancel} labelledBy={`${id}-t`}>
      <h2 id={`${id}-t`}>Confirm it is you</h2>
      <p>
        <strong>{action}</strong> needs a fresh step-up. Enter the 6-digit code from your authenticator.
      </p>
      <label className="mc-field" htmlFor={`${id}-c`}>
        <span>Authenticator code</span>
        <input
          id={`${id}-c`}
          className="mc-input mc-num"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
        />
      </label>
      {phase.kind === "error" ? <p role="alert">{phase.message}</p> : null}
      <div className="mc-actions">
        <button type="button" className="mc-btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="mc-btn" data-tone="primary" disabled={code.length !== 6 || phase.kind === "busy"} onClick={submit}>
          {phase.kind === "busy" ? "Verifying" : "Verify"}
        </button>
      </div>
    </ModalDialog>
  );
}
