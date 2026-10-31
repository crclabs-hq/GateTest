"use client";

import { useId, useState } from "react";
import { ModalDialog } from "./ModalDialog";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  /** The exact text the operator must type before the destructive button enables. */
  phrase: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Typed confirmation for destructive actions. */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const { open, title, description, phrase, confirmLabel, onConfirm, onCancel } = props;
  const [typed, setTyped] = useState("");
  const id = useId();
  const matches = typed === phrase;
  const close = () => {
    setTyped("");
    onCancel();
  };
  return (
    <ModalDialog open={open} onClose={close} labelledBy={`${id}-t`}>
      <h2 id={`${id}-t`}>{title}</h2>
      <p>{description}</p>
      <label className="mc-field" htmlFor={`${id}-i`}>
        <span>
          Type <code>{phrase}</code> to confirm
        </span>
        <input
          id={`${id}-i`}
          className="mc-input"
          value={typed}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setTyped(e.target.value)}
        />
      </label>
      <div className="mc-actions">
        <button type="button" className="mc-btn" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="mc-btn"
          data-tone="danger"
          disabled={!matches}
          onClick={() => {
            setTyped("");
            onConfirm();
          }}
        >
          {confirmLabel}
        </button>
      </div>
    </ModalDialog>
  );
}
