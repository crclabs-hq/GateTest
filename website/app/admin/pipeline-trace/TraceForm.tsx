"use client";

/**
 * The "New trace" panel: two fields and the submit. It owns no state; the
 * page holds the values and the request (a trace is a POST the page makes).
 */

import { TracePanel } from "./TracePanel";

function Field({ id, label, value, onChange, placeholder }: { id: string; label: string; value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <label className="gt-ds-fld" htmlFor={id}>
      <span>{label}</span>
      <input id={id} name={id} type="text" required value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
    </label>
  );
}

export function TraceForm({
  repoUrl,
  liveUrl,
  loading,
  onRepo,
  onLive,
  onSubmit,
}: {
  repoUrl: string;
  liveUrl: string;
  loading: boolean;
  onRepo: (v: string) => void;
  onLive: (v: string) => void;
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <TracePanel title="New trace" stamp="read-only">
        <form onSubmit={onSubmit} aria-busy={loading} className="gt-ds-form">
          <Field id="repoUrl" label="GitHub repo URL" value={repoUrl} onChange={onRepo} placeholder="https://github.com/owner/repo" />
          <Field id="liveUrl" label="Live URL" value={liveUrl} onChange={onLive} placeholder="https://example.com" />
          <div className="gt-ds-acts">
            <button type="submit" disabled={loading || !repoUrl.trim() || !liveUrl.trim()} className="gt-admin-btn gt-admin-btn-primary">
              {loading ? "Tracing…" : "Trace pipeline"}
            </button>
          </div>
        </form>
      </TracePanel>
  );
}
