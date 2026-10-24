"use client";

/**
 * Panel — every admin data panel, in exactly one of three read states
 * (docs/admin-audit/05-synthesis.md §2 "Three read states (<Panel>)").
 *
 *   ok           "Read 12s ago" in the header; the body renders the data.
 *                An ok read with no rows is VerifiedEmpty: "None. Verified:
 *                GET … → 200, 0 rows" — a zero only after a read that worked.
 *   failed       2 px ink rule, "▍ Failed". Says what could not be read, the
 *                consequence ("No number is shown because none was read"),
 *                method, endpoint, status, request id, since / attempts,
 *                and Retry. Never empty, never zero, never "healthy".
 *   cannot tell  Dashed border, "◌ Cannot tell". What cannot be decided and
 *                why, and the one action that would decide it.
 *
 * While the first read is in flight the body is blank for 400 ms, then says
 * "Still loading (Ns)"; adminFetch fails the read at 10 s. A refresh that
 * fails keeps the last ok data visible BELOW the failure, labelled with its
 * age — provenance, not a current reading.
 *
 * `partial`: a panel made of several reads (the Overview's Integrations) is
 * failed or cannot tell as a whole when any part is; the parts that DID read
 * are passed here and shown below the state, labelled as parts — the header
 * never says "Read Xs ago" over a part that failed.
 */

import { useId, type ReactNode } from "react";
import { readLine, type AdminRead, type ReadMeta } from "../../lib/admin-fetch";
import { Mark } from "./Mark";
import { RelativeTime } from "./RelativeTime";
import { useNow } from "./useNow";
import type { ReadView } from "./useAdminFetch";

const LOADING_QUIET_MS = 400;
const DEFAULT_CONSEQUENCE = "No number is shown because none was read.";

export type PanelState = "loading" | "ok" | "failed" | "cannot-tell";

/** Which of the states a view is in. Pure. */
export function panelStateOf(view: Pick<ReadView<unknown>, "current">): PanelState {
  if (!view.current) return "loading";
  return view.current.state;
}

/** Header stamp: "Read 12s ago" · "▍ Failed · 12s ago" · "◌ Cannot tell". */
export function ReadStamp({ view }: { view: ReadView<unknown> }) {
  const state = panelStateOf(view);
  const refreshing = view.loadingSince !== null && view.current !== null;
  return (
    <span className="gt-read-stamp" data-state={state}>
      {state === "loading" && "Loading"}
      {state === "ok" && <RelativeTime value={view.current!.meta.at} prefix="Read" />}
      {state === "failed" && (
        <>
          <Mark kind="failed" />
          <b>Failed</b> · <RelativeTime value={view.current!.meta.at} />
        </>
      )}
      {state === "cannot-tell" && (
        <>
          <Mark kind="notrun" />
          <b>Cannot tell</b>
        </>
      )}
      {refreshing && " · refreshing"}
    </span>
  );
}

export interface FailedStateProps {
  /** What could not be read, e.g. "the payments API". */
  what?: string;
  read: Extract<AdminRead<unknown>, { state: "failed" }>;
  consequence?: string;
  attempts?: number;
  since?: number | null;
  onRetry?: () => void;
}

export function FailedState({ what, read, consequence = DEFAULT_CONSEQUENCE, attempts, since, onRetry }: FailedStateProps) {
  return (
    <div className="gt-fail" role="status">
      <div className="gt-state-t">Failed — {what ?? `could not read ${read.meta.endpoint}`}</div>
      <div>
        {read.message.replace(/[.\s]+$/, "")}. {consequence}
      </div>
      <div className="gt-state-ep">
        {readLine(read.meta)}
        {since ? (
          <>
            <br />
            since <RelativeTime value={since} />
            {attempts && attempts > 1 ? ` · ${attempts} attempts` : ""}
          </>
        ) : null}
      </div>
      <div className="gt-state-acts">
        {onRetry && (
          <button type="button" className="gt-admin-btn" onClick={onRetry}>
            Retry
          </button>
        )}
        {read.kind === "unauthorized" && (
          <a className="gt-admin-btn" href="/admin">
            Sign in
          </a>
        )}
      </div>
    </div>
  );
}

export interface CannotTellStateProps {
  reason: string;
  /** "Either … or … — this panel cannot decide." */
  explain?: ReactNode;
  /** The one action that decides it. */
  action?: ReactNode;
  meta?: ReadMeta;
}

export function CannotTellState({ reason, explain, action, meta }: CannotTellStateProps) {
  return (
    <div className="gt-cannot" role="status">
      <div className="gt-state-t">Cannot tell — {reason}</div>
      <p>{explain ?? "The server answered, but its answer is that it could not check. This panel cannot decide."}</p>
      {meta ? <div className="gt-state-ep">{readLine(meta)}</div> : null}
      {action ? <div className="gt-state-acts">{action}</div> : null}
    </div>
  );
}

export function VerifiedEmpty({ meta, fill }: { meta: ReadMeta; fill?: ReactNode }) {
  return (
    <div className="gt-verified">
      <div className="gt-state-t">None</div>
      <div className="gt-state-ep">
        Verified: {meta.method} {meta.endpoint} → {meta.status}, 0 rows
      </div>
      {fill ? <p>{fill}</p> : null}
    </div>
  );
}

function StillLoading({ since }: { since: number | null }) {
  const now = useNow();
  if (since === null || now === null || now - since < LOADING_QUIET_MS) return null;
  return <p className="gt-loading">Still loading ({Math.max(0, Math.floor((now - since) / 1000))} s)</p>;
}

export interface PanelProps<T> {
  title: string;
  view: ReadView<T>;
  /** What the panel reads, in words, for the failed headline. */
  what?: string;
  consequence?: string;
  /** Definition footer for a disputable number. */
  definition?: ReactNode;
  /** An ok read that is empty renders VerifiedEmpty instead of children. */
  isEmpty?: (data: T) => boolean;
  /** What would fill an empty panel. */
  emptyFill?: ReactNode;
  cannotTell?: Omit<CannotTellStateProps, "reason" | "meta">;
  /** The parts that did read, when the panel is failed or cannot tell as a whole. Ignored on an ok panel. */
  partial?: ReactNode;
  children: (data: T) => ReactNode;
}

export function Panel<T>({ title, view, what, consequence, definition, isEmpty, emptyFill, cannotTell, partial, children }: PanelProps<T>) {
  const headingId = useId();
  const state = panelStateOf(view);
  const cur = view.current;
  const lastOk = state === "ok" ? null : view.lastOk;

  return (
    <section className="gt-panel" data-state={state} aria-labelledby={headingId} aria-busy={state === "loading" || undefined}>
      <div className="gt-panel-h">
        <h2 id={headingId}>{title}</h2>
        <ReadStamp view={view as ReadView<unknown>} />
      </div>
      <div className="gt-panel-b">
        {state === "loading" && <StillLoading since={view.loadingSince} />}
        {cur?.state === "ok" &&
          (isEmpty?.(cur.data) ? <VerifiedEmpty meta={cur.meta} fill={emptyFill} /> : children(cur.data))}
        {cur?.state === "failed" && (
          <FailedState
            what={what}
            read={cur}
            consequence={consequence}
            attempts={view.attempts}
            since={view.notOkSince}
            onRetry={view.retry}
          />
        )}
        {cur?.state === "cannot-tell" && <CannotTellState reason={cur.reason} meta={cur.meta} {...cannotTell} />}
        {partial && (cur?.state === "failed" || cur?.state === "cannot-tell") && (
          <div className="gt-lastknown gt-partread" role="group" aria-label="Parts that did read">
            <div className="gt-lastknown-h">Parts of this panel that did read — current, but the panel is not ok as a whole</div>
            {partial}
          </div>
        )}
        {lastOk && (
          <div className="gt-lastknown" role="group" aria-label="Last known value">
            <div className="gt-lastknown-h">
              Last good read <RelativeTime value={lastOk.meta.at} /> — shown for reference, not current
            </div>
            {children(lastOk.data)}
          </div>
        )}
      </div>
      {definition ? <div className="gt-def">{definition}</div> : null}
    </section>
  );
}
