"use client";

/**
 * /admin/secrets — the panel's title bar, loading and load-error screens,
 * status cards (store, env file, step-up), the notice list and the "not
 * applied yet" notice. Presentational only; the panel owns the state.
 */

import type { ReactNode } from "react";
import { StatusLabel } from "../_ui";
import type { SecretsList } from "./api";
import { applyStateCopy, errorCopy } from "./logic";
import { runningSummary } from "./running-logic";
import { reasonFor } from "../../lib/secrets/reasons";

const FIX_DOC = "docs/ops/secrets-panel.md";

export type Notice = { id: number; tone: "ok" | "attention" | "neutral"; text: string };

export function Mark({ shape, ink }: { shape: "dot" | "ring"; ink: "accent" | "ink" | "muted" }) {
  return <span className={`gs-mark ${shape} ${ink}`} aria-hidden="true" />;
}

const LOCAL_SUB =
  "Infrastructure secrets for this service. Values are typed here by the owner, encrypted at rest, written to the service env file on Apply, and never shown back — only an 8-character fingerprint.";
const TALLRIG_SUB =
  "Runtime secrets for this service. Tallrig is the source of truth: edit them there and the box pulls them. Values are never shown here — only an 8-character fingerprint.";

export function Header({ children, tallrigSource = false }: { children?: ReactNode; tallrigSource?: boolean }) {
  return (
    <div className="gs-head">
      <div>
        <h1 className="gs-title">Secrets</h1>
        <p className="gs-sub">{tallrigSource ? TALLRIG_SUB : LOCAL_SUB}</p>
      </div>
      {children ? <div className="gs-head-actions">{children}</div> : null}
    </div>
  );
}

export function LoadingScreen() {
  return (
    <div className="gs-wrap">
      <Header />
      <p className="gs-loading" role="status">
        Loading secrets…
      </p>
    </div>
  );
}

export function LoadErrorScreen({ status, code, onRetry }: { status: number; code: string; onRetry: () => void }) {
  const storeDown = code === "store_unavailable" || status === 503;
  return (
    <div className="gs-wrap">
      <Header />
      <div className="gs-empty" role="alert">
        <p className="gs-strong gs-ink-ink">{storeDown ? "Secrets store unavailable" : "Could not load secrets"}</p>
        <p>{errorCopy(code, status)}</p>
        {storeDown ? (
          <p className="gs-small">
            Owner fix: set the master key on the box, then reload. Steps in <code className="gs-mono">{FIX_DOC}</code>.
          </p>
        ) : null}
        <p>
          <button type="button" className="gs-btn" onClick={onRetry}>
            Try again
          </button>
        </p>
      </div>
    </div>
  );
}

export function NoticeList({ notices }: { notices: Notice[] }) {
  return (
    <div className="gs-notices" role="status" aria-live="polite">
      {notices.map((n) => (
        <p key={n.id} className={`gs-notice${n.tone === "attention" ? " attention" : n.tone === "neutral" ? " neutral" : ""}`}>
          {n.text}
        </p>
      ))}
    </div>
  );
}

export function StatusCards({ data, now, freshLabel }: { data: SecretsList; now: number; freshLabel: string | null }) {
  const storeReady = data.storeReady;
  const applyLine = applyStateCopy(data.applyState, now);
  // Pending (store changed, not applied yet) is the normal state between a
  // save and Apply: a hollow muted ring and regular weight, never the
  // semibold "problem" treatment.
  const problem = !applyLine.ok && !applyLine.pending;
  return (
    <section className="gs-status" aria-label="Status">
      <div className="gs-status-card">
        <h2>Store</h2>
        {storeReady ? (
          <p className="gs-status-line">
            <Mark shape="dot" ink="accent" /> Ready
            {data.keyVersion !== null && data.keyVersion !== undefined ? (
              <span className="gs-small">· key v{String(data.keyVersion)}</span>
            ) : null}
          </p>
        ) : (
          <StoreProblem storeError={data.storeError} />
        )}
      </div>
      <div className="gs-status-card">
        <h2>Env file</h2>
        <p className={`gs-status-line${problem ? " gs-strong" : ""}`}>
          <Mark shape={applyLine.ok ? "dot" : "ring"} ink={applyLine.ok ? "accent" : applyLine.pending ? "muted" : "ink"} />{" "}
          {applyLine.text}
        </p>
        {data.unitEnvPath ? (
          <p className="gs-status-fix">
            Writes <code>{data.unitEnvPath}</code>
          </p>
        ) : null}
      </div>
      <RunningCard data={data} />
      <div className="gs-status-card">
        <h2>Step-up</h2>
        <p className="gs-status-line">
          {freshLabel ? (
            <>
              <Mark shape="dot" ink="accent" /> {freshLabel}
            </>
          ) : (
            <>
              <Mark shape="ring" ink="muted" /> Password asked on the next change or reveal
            </>
          )}
        </p>
      </div>
    </section>
  );
}

/** Why the store is not ready, in the words for the ACTUAL cause (never "master key" for a database problem). */
function StoreProblem({ storeError }: { storeError?: string }) {
  const r = reasonFor(storeError);
  return (
    <>
      <p className="gs-status-line gs-strong" data-store-reason={r.code}>
        <Mark shape="dot" ink="ink" /> {r.title}
      </p>
      <p className="gs-status-fix">
        {r.fix} <span className="gs-small">(code <code>{r.code}</code>{r.detail ? `, ${r.detail}` : ""})</span>
      </p>
      <p className="gs-status-fix">
        Steps in <code>{r.runbook}</code>.
      </p>
    </>
  );
}

/**
 * Are the stored values the ones the running process holds? Three states
 * (ok / waiting / cannot tell) from running-logic.js runningSummary; the env-file card
 * above only proves the FILE was written, this one shows whether the service
 * picked it up. `data-running-state` is what the e2e spec reads.
 */
function RunningCard({ data }: { data: SecretsList }) {
  const r = runningSummary(data);
  return (
    <div className="gs-status-card" data-running-state={r.state}>
      <h2>Running process</h2>
      <p className="gs-status-line">
        <StatusLabel kind={r.kind}>{r.state === "cannot_tell" ? `${r.text} — ${r.detail}` : r.text}</StatusLabel>
      </p>
      {r.state !== "cannot_tell" && r.detail ? <p className="gs-status-fix">{r.detail}</p> : null}
    </div>
  );
}

/**
 * Shown while the store holds changes the env file does not have yet
 * (listing reason `out_of_sync`). Neutral: this is the expected state after a
 * save whose own apply did not run, not a failure.
 */
export function PendingApplyNotice({
  storeReady,
  applying,
  onApply,
}: {
  storeReady: boolean;
  applying: boolean;
  onApply: () => void;
}) {
  return (
    <div className="gs-notice neutral gs-notice-row" role="status">
      <span>
        The store has changes the env file does not have yet. Apply to service writes them; the Running process card
        then shows when the service has loaded them.
      </span>
      <button type="button" className="gs-btn small primary" disabled={!storeReady || applying} onClick={onApply}>
        {applying ? "Applying…" : "Apply to service"}
      </button>
    </div>
  );
}
