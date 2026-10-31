"use client";

/**
 * /admin/secrets — the secrets table: one tbody per tier, one row per
 * secret, a shadow callout under a shadowed row. Presentational only.
 */

import { useState } from "react";
import { StatusLabel } from "../_ui";
import { AuditDrawer } from "./AuditDrawer";
import { HistoryDrawer } from "./HistoryDrawer";
import type { SecretItem } from "./api";
import {
  livenessDetail,
  livenessMark,
  relativeTime,
  shadowCopy,
  shortFingerprint,
  sourceLabel,
  stateMark,
  type groupByTier,
} from "./logic";
import { Mark } from "./PanelHeader";
import { runningMark } from "./running-logic";
import { originView, reasonText } from "./source-logic";
import { controlReason } from "../../lib/secrets/reasons";
import type { SourceState } from "./api";

const COLUMNS = 7;

/** DOM id of a secret's row — what /admin/secrets/:id scrolls to and focuses. */
export const secretRowId = (name: string) => `secret-row-${name}`;

export function SecretsTable({
  focusName = null,
  groups,
  now,
  storeReady,
  storeError = null,
  sourceState = "never",
  localOpen = true,
  verifyingName,
  onSet,
  onReveal,
  onDelete,
  onVerify,
}: {
  focusName?: string | null;
  groups: ReturnType<typeof groupByTier<SecretItem>>;
  now: number;
  storeReady: boolean;
  /** Why the store is not ready (the listing's storeError code), worded by reasons.js on each disabled control. */
  storeError?: string | null;
  sourceState?: SourceState;
  /**
   * False while the break-glass disclosure is closed: Replace / Reveal / Delete are folded into one Edit
   * button (GateTest's own edit action; the old "Edit in Tallrig" text cell is gone). History and Audit are
   * read-only metadata and are always drawn.
   */
  localOpen?: boolean;
  verifyingName: string | null;
  onSet: (item: SecretItem) => void;
  onReveal: (name: string) => void;
  onDelete: (name: string) => void;
  onVerify: (name: string) => void;
}) {
  // The per-row drawers live here so the table is self-contained: History and Audit open on the row's name.
  const [drawer, setDrawer] = useState<{ kind: "history" | "audit"; name: string } | null>(null);
  return groups.length === 0 ? (
    <div className="gs-empty">
      <p>No secrets are declared yet.</p>
      <p className="gs-small">Add a custom secret, or declare required ones in the server&apos;s secrets catalogue.</p>
    </div>
  ) : (
    <div className="gs-table-wrap">
      <table className="gs-table">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">State</th>
            <th scope="col">Source</th>
            <th scope="col">Fingerprint</th>
            <th scope="col">Updated</th>
            <th scope="col">Liveness</th>
            <th scope="col">
              <span className="gs-sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        {groups.map((g) => (
          <tbody key={g.tier}>
            <tr className="gs-tier-row">
              <th scope="colgroup" colSpan={COLUMNS}>
                {g.label} <span className="gs-small">({g.items.length})</span>
              </th>
            </tr>
            {g.items.map((item) => (
              <SecretRow
                key={item.name}
                item={item}
                focused={item.name === focusName}
                now={now}
                storeReady={storeReady}
                storeError={storeError}
                sourceState={sourceState}
                localOpen={localOpen}
                verifying={verifyingName === item.name}
                onSet={() => onSet(item)}
                onReveal={() => onReveal(item.name)}
                onDelete={() => onDelete(item.name)}
                onVerify={() => onVerify(item.name)}
                onHistory={() => setDrawer({ kind: "history", name: item.name })}
                onAudit={() => setDrawer({ kind: "audit", name: item.name })}
                onEdit={() => onSet(item)}
              />
            ))}
          </tbody>
        ))}
      </table>
      {drawer?.kind === "history" ? <HistoryDrawer name={drawer.name} onClose={() => setDrawer(null)} /> : null}
      {drawer?.kind === "audit" ? <AuditDrawer name={drawer.name} onClose={() => setDrawer(null)} /> : null}
    </div>
  );
}

function SecretRow({
  item,
  focused,
  now,
  storeReady,
  storeError,
  sourceState,
  localOpen,
  verifying,
  onSet,
  onReveal,
  onDelete,
  onVerify,
  onHistory,
  onAudit,
  onEdit,
}: {
  item: SecretItem;
  focused: boolean;
  now: number;
  storeReady: boolean;
  storeError: string | null;
  sourceState: SourceState;
  localOpen: boolean;
  verifying: boolean;
  onSet: () => void;
  onReveal: () => void;
  onDelete: () => void;
  onVerify: () => void;
  onHistory: () => void;
  onAudit: () => void;
  onEdit: () => void;
}) {
  const mark = stateMark(item.state);
  const live = livenessMark(item.liveness);
  const fp = shortFingerprint(item.fingerprint);
  const inStore = item.source === "store" || item.source === "both";
  const updated = item.updatedAt ? relativeTime(item.updatedAt, now) : "";
  const running = runningMark(item.running);
  const origin = originView(item.origin, sourceState);
  const shownFp = fp || origin.fingerprint;
  // Why each control is off, in words (reasons.js): never a bare code.
  const ctx = { storeReady, storeError, inStore, state: item.state };
  const setWhy = reasonText(controlReason("set", ctx));
  const verifyWhy = reasonText(controlReason("verify", ctx));
  const revealWhy = reasonText(controlReason("reveal", ctx));
  const deleteWhy = reasonText(controlReason("delete", ctx));

  return (
    <>
      <tr
        className="gs-row"
        id={secretRowId(item.name)}
        tabIndex={focused ? -1 : undefined}
        data-focused={focused || undefined}
        aria-current={focused ? "location" : undefined}
      >
        <td data-label="Name">
          <div className="gs-name">{item.name}</div>
          {item.why ? <div className="gs-why">{item.why}</div> : null}
        </td>
        <td data-label="State">
          <span className={`gs-cell-line${mark.strong ? " gs-strong gs-ink-ink" : ""}`}>
            <Mark shape={mark.shape} ink={mark.ink} />
            {mark.label}
          </span>
        </td>
        <td data-label="Source">
          {origin.label || sourceLabel(item.source)}
          {origin.detail ? <div className="gs-small">{origin.detail}</div> : null}
          {running ? (
            <div className="gs-small gs-running" data-running={item.running ?? "unknown"}>
              <StatusLabel kind={running.kind}>{running.label}</StatusLabel>
            </div>
          ) : null}
        </td>
        <td data-label="Fingerprint">
          {shownFp ? (
            <span>
              <span className="gs-sr-only">fingerprint </span>
              <span className="gs-small" aria-hidden="true">
                fingerprint{" "}
              </span>
              <span className="gs-fp">{shownFp}</span>
            </span>
          ) : (
            <span className="gs-small">—</span>
          )}
        </td>
        <td data-label="Updated">
          {item.updatedAt ? (
            <span>
              <time dateTime={item.updatedAt} title={item.updatedAt}>
                {updated || item.updatedAt}
              </time>
              {item.updatedBy ? <span className="gs-small"> by {item.updatedBy}</span> : null}
            </span>
          ) : (
            <span className="gs-small">—</span>
          )}
        </td>
        <td data-label="Liveness">
          <span className={`gs-ink-${live.ink}${live.strong ? " gs-strong" : ""}`}>{live.label}</span>
          <div className="gs-small">{livenessDetail(item.liveness, item.lastVerifiedAt, now)}</div>
        </td>
        <td data-label="Actions">
          {item.reserved ? (
            <span className="gs-reserved">Reserved — set in the box env file only</span>
          ) : (
            <div className="gs-actions">
              <button type="button" className="gs-btn small" disabled={verifying || Boolean(verifyWhy)} title={verifyWhy || undefined} onClick={onVerify}>
                {verifying ? "Verifying…" : "Verify"}
                {verifyWhy ? <span className="gs-sr-only"> unavailable: {verifyWhy}</span> : null}
              </button>
              <button type="button" className="gs-btn small" disabled={!storeReady} onClick={onHistory}>
                History
                <span className="gs-sr-only"> of {item.name}</span>
              </button>
              <button type="button" className="gs-btn small" disabled={!storeReady} onClick={onAudit}>
                Audit
                <span className="gs-sr-only"> trail of {item.name}</span>
              </button>
              {localOpen ? (
                <>
                  <button type="button" className="gs-btn small" disabled={Boolean(setWhy)} title={setWhy || undefined} onClick={onSet}>
                    {item.state === "set" ? "Replace" : "Set"}
                    {setWhy ? <span className="gs-sr-only"> unavailable: {setWhy}</span> : null}
                  </button>
                  <button type="button" className="gs-btn small" disabled={Boolean(revealWhy)} title={revealWhy || undefined} onClick={onReveal}>
                    Reveal
                    {revealWhy ? <span className="gs-sr-only"> unavailable: {revealWhy}</span> : null}
                  </button>
                  <button type="button" className="gs-btn small destructive" disabled={Boolean(deleteWhy)} title={deleteWhy || undefined} onClick={onDelete}>
                    Delete
                    {deleteWhy ? <span className="gs-sr-only"> unavailable: {deleteWhy}</span> : null}
                  </button>
                </>
              ) : (
                <button type="button" className="gs-btn small" onClick={onEdit}>
                  Edit
                </button>
              )}
            </div>
          )}
        </td>
      </tr>
      {item.shadowed ? (
        <tr className="gs-callout-row">
          <td colSpan={COLUMNS}>
            <p className="gs-callout">
              <Mark shape="ring" ink="ink" />
              {shadowCopy(item.shadowWinner)}
            </p>
          </td>
        </tr>
      ) : null}
    </>
  );
}
