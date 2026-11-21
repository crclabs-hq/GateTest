/**
 * "Time from queued to started (first attempt)" — the owner's trigger for resizing the app box.
 * Reads the `queueWait` section of GET /api/admin/ops (lib/queue-wait-stats.js,
 * which owns the thresholds). One plain sentence first, the figures under it;
 * a figure that was not measured says so and is never shown as zero.
 */

type OpsState = "ok" | "warn" | "fail" | "not_checked";

export interface QueueWaitData {
  state: OpsState;
  headline?: string;
  reason: string;
  jobs7d?: number;
  jobsPerDay7d?: number;
  waitSec?: { p50_24h: number | null; p95_24h: number | null; p50_7d: number | null; p95_7d: number | null };
  queuedNow?: number;
  backoffNow?: number;
  retriedExcluded7d?: number;
  longestWaitingSec?: number | null;
  capped?: { checked: true; share: number; capped: number; of: number } | { checked: false; reason: string };
}

const BADGE: Record<OpsState, string> = { ok: "ok", warn: "warn", fail: "bad", not_checked: "muted" };
const LABEL: Record<OpsState, string> = { ok: "ok", warn: "warn", fail: "fail", not_checked: "not checked" };

function dur(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return "not checked";
  if (s < 90) return `${Math.round(s)}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${Math.round(m / 60)} h`;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="gt-admin-qw-row">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

export function QueueWaitCard({ data }: { data: QueueWaitData | undefined }) {
  if (!data) {
    return (
      <div className="gt-admin-qw" data-state="not_checked">
        <h3>Time from queued to started (first attempt)</h3>
        <p className="gt-admin-ops-reason">Not checked: this snapshot did not include the queue wait figures.</p>
      </div>
    );
  }
  const w = data.waitSec;
  const capped = data.capped;
  return (
    <div className="gt-admin-qw" data-state={data.state}>
      <div className="gt-admin-ops-tile-head">
        <h3>Time from queued to started (first attempt)</h3>
        <span className={`gt-admin-badge ${BADGE[data.state]}`}>{LABEL[data.state]}</span>
      </div>
      <p className="gt-admin-qw-headline">{data.headline ?? "Not checked"}</p>
      <p className="gt-admin-ops-reason">{data.reason}</p>
      {w && (
        <dl className="gt-admin-qw-grid">
          <Row label="Wait, last 24 h (median / p95)" value={`${dur(w.p50_24h)} / ${dur(w.p95_24h)}`} />
          <Row label="Wait, last 7 days (median / p95)" value={`${dur(w.p50_7d)} / ${dur(w.p95_7d)}`} />
          <Row label="Waiting now (ready to run)" value={`${data.queuedNow ?? 0} queued · longest ${data.queuedNow ? dur(data.longestWaitingSec) : "none"}${data.backoffNow ? ` · ${data.backoffNow} retrying` : ""}`} />
          <Row label="Scans per day (7-day average)" value={`${data.jobsPerDay7d ?? 0}`} />
          <Row
            label="Cut short by the file or time cap"
            value={capped && capped.checked ? `${capped.share}% (${capped.capped} of ${capped.of} scans, 7 days)` : "not checked"}
          />
        </dl>
      )}
      <p className="gt-admin-ops-reason">
        First attempt only: a retried scan is left out{data.retriedExcluded7d ? ` (${data.retriedExcluded7d} in 7 days)` : ""}. Resize when the day&apos;s p95
        wait is over 10 min on 3 of the last 7 UTC days (a day with under 5 scans is not counted). Noticeable when the 7-day p95 is 2 min
        or more, or any single day is over 10 min. Nothing is said under 20 scans.
      </p>
      {capped && !capped.checked && <p className="gt-admin-ops-reason">{capped.reason}</p>}
    </div>
  );
}
