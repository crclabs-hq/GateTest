"use client";

/**
 * /admin/secrets — the "Source of truth: Tallrig" card and the break-glass
 * disclosure (GT-F.96). Presentational only: everything it decides lives in
 * ./source-logic.js, and the panel owns the state and the pull call.
 *
 * Names, fingerprints and reasons only. The listing never carries a value
 * from a pull, so there is nothing here that could show one.
 */

import { StatusLabel } from "../_ui";
import type { TallrigSource } from "./api";
import { LOCAL_OVERRIDE_WARNING, SETUP_STEPS, sourceView } from "./source-logic";

export function TallrigSourceCard({
  source,
  now,
  pulling,
  onPull,
  onApplyRemovals,
}: {
  source: TallrigSource;
  now: number;
  pulling: boolean;
  onPull: () => void;
  onApplyRemovals: () => void;
}) {
  const v = sourceView(source, now);
  return (
    <section className="gs-source" aria-label="Source of truth" data-source-state={v.state}>
      <div className="gs-source-head">
        <div>
          <h2 className="gs-source-title">Source of truth: Tallrig</h2>
          <p className="gs-status-line">
            <StatusLabel kind={v.kind}>{v.badge}</StatusLabel>
          </p>
        </div>
        <div className="gs-head-actions">
          {source.editUrl ? (
            <a className="gs-btn" href={source.editUrl} target="_blank" rel="noopener noreferrer">
              Edit secrets in Tallrig
            </a>
          ) : (
            <span className="gs-small">Tallrig&apos;s address is not configured, so there is no link to its secrets page.</span>
          )}
          <button type="button" className="gs-btn primary" disabled={pulling} onClick={onPull}>
            {pulling ? "Requesting…" : "Pull now"}
          </button>
        </div>
      </div>

      <p className="gs-source-line">{v.headline}</p>
      {v.waiting ? (
        <p className="gs-notice neutral" role="status">
          {v.waitingText}
        </p>
      ) : null}

      <dl className="gs-source-facts">
        <div>
          <dt>Last pull</dt>
          <dd>{v.pulledText}</dd>
        </div>
        <div>
          <dt>Last attempt</dt>
          <dd>{v.attemptText}</dd>
        </div>
        <div>
          <dt>Tenant</dt>
          <dd>{v.tenantText}</dd>
        </div>
        <div>
          <dt>Keys</dt>
          <dd>{v.countsText}</dd>
        </div>
      </dl>

      {source.reason ? (
        <p className="gs-source-reason" role="status">
          <span className="gs-strong">{source.reason.title}.</span> {source.reason.fix}{" "}
          <span className="gs-small">
            (code <code>{source.reason.code}</code>
            {source.reason.detail ? `, ${source.reason.detail}` : ""})
          </span>
        </p>
      ) : null}

      {v.removals.length > 0 ? (
        <div className="gs-source-names" data-would-drop>
          <p className="gs-strong">Would be removed ({v.removals.length})</p>
          <ul>
            {v.removals.map((n: string) => (
              <li key={n}>
                <span className="gs-fp">{n}</span> — Tallrig no longer has it
              </li>
            ))}
          </ul>
          <button type="button" className="gs-btn small" disabled={pulling} onClick={onApplyRemovals}>
            Apply removals
          </button>
        </div>
      ) : null}

      <NameReasons label="Refused" names={source.refused} />
      <NameReasons label="Unreadable" names={source.unreadable} />

      {v.showSetup ? (
        <div className="gs-source-setup">
          <p className="gs-strong">To set this box up</p>
          <ol>
            {SETUP_STEPS.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <p className="gs-small">
            Steps in <code>{source.runbook}</code>. Until then the local controls below work as before.
          </p>
        </div>
      ) : null}
    </section>
  );
}

function NameReasons({ label, names }: { label: string; names: { name: string; code: string; title: string; fix: string }[] }) {
  if (names.length === 0) return null;
  return (
    <div className="gs-source-names">
      <p className="gs-strong">
        {label} ({names.length})
      </p>
      <ul>
        {names.map((n) => (
          <li key={n.name}>
            <span className="gs-fp">{n.name}</span> — {n.title}. {n.fix}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The break-glass disclosure: while Tallrig is the source, the local vault's
 * Set, Delete, Reveal and Add controls stay hidden until the owner opens this.
 */
export function LocalOverrideDisclosure({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <div className="gs-breakglass">
      <button type="button" className="gs-btn small" aria-expanded={open} aria-controls="gs-breakglass-note" onClick={onToggle}>
        Local break-glass override
      </button>
      <p id="gs-breakglass-note" className="gs-small" hidden={!open}>
        {LOCAL_OVERRIDE_WARNING}
      </p>
    </div>
  );
}
