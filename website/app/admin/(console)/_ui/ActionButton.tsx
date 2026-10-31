"use client";

import { useId, useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { StepUpPrompt } from "./StepUpPrompt";

interface ActionButtonProps {
  label: string;
  /** The role the server requires; shown before the click. */
  role: string;
  /** True when the action needs a fresh step-up; shown before the click. */
  stepUp: boolean;
  onRun: () => void;
  /** Destructive actions ask for this phrase to be typed. */
  confirmPhrase?: string;
  disabledReason?: string;
}

/** An action that tells the operator what it needs before they click it. */
export function ActionButton({ label, role, stepUp, onRun, confirmPhrase, disabledReason }: ActionButtonProps) {
  const [stage, setStage] = useState<"idle" | "stepup" | "confirm">("idle");
  const hint = useId();
  const afterStepUp = () => (confirmPhrase ? setStage("confirm") : (setStage("idle"), onRun()));
  const start = () => (stepUp ? setStage("stepup") : afterStepUp());
  return (
    <span>
      <button
        type="button"
        className="mc-btn"
        data-tone={confirmPhrase ? "danger" : undefined}
        aria-describedby={hint}
        disabled={Boolean(disabledReason)}
        onClick={start}
      >
        {label}
      </button>
      <span id={hint} className="mc-requires">
        {disabledReason ?? `Requires ${role}${stepUp ? " and step-up" : ""}`}
      </span>
      <StepUpPrompt open={stage === "stepup"} action={label} onVerified={afterStepUp} onCancel={() => setStage("idle")} />
      {confirmPhrase ? (
        <ConfirmDialog
          open={stage === "confirm"}
          title={label}
          description="This cannot be undone from this screen."
          phrase={confirmPhrase}
          confirmLabel={label}
          onConfirm={() => {
            setStage("idle");
            onRun();
          }}
          onCancel={() => setStage("idle")}
        />
      ) : null}
    </span>
  );
}
