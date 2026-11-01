"use client";

/**
 * Value history: the previous versions of one secret, newest first, with
 * Restore. Metadata only (fingerprint, who, when); a value is never listed.
 * Restore needs step-up like any change: this drawer asks for it itself, so it
 * works wherever it is opened. A restored version becomes the live value and
 * the value it replaced is kept in turn, so a restore can be undone.
 */

import { useCallback, useEffect, useId, useState } from "react";
import { Modal } from "./Modal";
import { StepUpDialog } from "./StepUpDialog";
import { listHistory, restoreVersion, type HistoryVersion } from "./api";
import { relativeTime, shortFingerprint } from "./logic";
import { messageFor } from "./errors";
import { useStepUp } from "./useStepUp";

export function HistoryDrawer({ name, onClose, onRestored }: { name: string; onClose: () => void; onRestored?: () => void }) {
  const titleId = useId();
  const [versions, setVersions] = useState<HistoryVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [now] = useState(() => Date.now());
  const stepUp = useStepUp();

  const load = useCallback(() => {
    let cancelled = false;
    listHistory(name)
      .then((r) => {
        if (!cancelled) setVersions(Array.isArray(r.versions) ? r.versions : []);
      })
      .catch((err) => {
        if (!cancelled) setError(messageFor(err));
      });
    return () => {
      cancelled = true;
    };
  }, [name]);

  useEffect(() => load(), [load]);

  async function onRestore(v: HistoryVersion) {
    setBusyId(v.id);
    setError(null);
    setNote(null);
    try {
      await stepUp.guarded(() => restoreVersion(name, v.id));
      setNote(`Restored version ${shortFingerprint(v.fingerprint)}. The value it replaced is kept below.`);
      onRestored?.();
      load();
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      <Modal labelledBy={titleId} onClose={onClose} className="gs-drawer">
        <div className="gs-dialog-body">
          <div className="gs-head">
            <h2 id={titleId}>
              History of <span className="gs-mono">{name}</span>
            </h2>
            <button type="button" className="gs-btn small" onClick={onClose} data-autofocus>
              Close
            </button>
          </div>
          <p>The last 10 versions this secret replaced. Fingerprints only — values are never listed. Restoring puts one back as the live value.</p>
          {error ? (
            <p className="gs-error" role="alert">
              {error}
            </p>
          ) : null}
          {note ? (
            <p className="gs-status-line" aria-live="polite">
              {note}
            </p>
          ) : null}
          {versions === null && !error ? (
            <p className="gs-small">Loading…</p>
          ) : versions !== null && versions.length === 0 ? (
            <p className="gs-small">No earlier versions are kept yet. The next change keeps the value it replaces.</p>
          ) : (
            <ul className="gs-audit">
              {(versions ?? []).map((v) => (
                <li key={v.id}>
                  <span className="gs-audit-what">
                    fingerprint <span className="gs-fp">{shortFingerprint(v.fingerprint)}</span>
                  </span>
                  <span>{v.replacedBy ? `replaced by ${v.replacedBy}` : "replaced"}</span>
                  <time dateTime={v.replacedAt} title={v.replacedAt}>
                    {relativeTime(v.replacedAt, now) || v.replacedAt}
                  </time>
                  <button
                    type="button"
                    className="gs-btn small"
                    disabled={busyId !== null || !v.restorable}
                    title={v.restorable ? undefined : "The master key that sealed this version is not loaded. Run scripts/ops/secrets-history-rekey.js."}
                    onClick={() => onRestore(v)}
                  >
                    {busyId === v.id ? "Restoring…" : "Restore"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Modal>
      {stepUp.open ? <StepUpDialog onClose={() => stepUp.finish(false)} onSuccess={() => stepUp.finish(true)} /> : null}
    </>
  );
}
