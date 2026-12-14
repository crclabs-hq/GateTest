import type { EstateFreshnessSummary, EstatePlatformFreshness } from "@/app/lib/control/read/estate-freshness";
import { StatusDot } from "../(console)/_ui/StatusDot";
import type { TileState } from "../(console)/_ui/states";

const finite = (v: number | null): v is number => typeof v === "number" && Number.isFinite(v);
const nonNeg = (v: number | null): v is number => finite(v) && v >= 0;

const overallBadge = (s: EstateFreshnessSummary): { state: TileState; label: string } =>
  s.status === "ok" ? { state: "LIVE", label: `FRESH (< ${s.slaHours}h)` }
    : s.status === "alert" ? { state: "FLAGGED", label: s.overdueCount > 0 ? `RED ALERT (${s.overdueCount} overdue)` : "RED ALERT" }
      : { state: "NOT CHECKED", label: "NOT CHECKED" };

const rowBadge = (p: EstatePlatformFreshness): { state: TileState; label: string } =>
  p.status === "ok" ? { state: "LIVE", label: "FRESH" }
    : p.reason === "never_reported" ? { state: "FLAGGED", label: "MISSING" }
      : p.reason === "future_timestamp" ? { state: "FLAGGED", label: "FUTURE TS" }
        : p.reason === "invalid_repo_slug" ? { state: "FLAGGED", label: "INVALID" }
          : { state: "FLAGGED", label: "OVERDUE" };

const formatAge = (p: EstatePlatformFreshness): string =>
  p.reason === "invalid_repo_slug" ? "invalid"
    : p.reason === "future_timestamp" ? (finite(p.ageHours) ? `future (${Math.abs(p.ageHours)}h ahead)` : "future timestamp")
      : nonNeg(p.ageHours) ? `${p.ageHours}h` : "never";

const formatAlertItem = (p: EstatePlatformFreshness): string => {
  const name = p.repo || "(invalid slug)";
  const last = p.acceptedAt ? `, last ${p.acceptedAt}` : "";
  if (p.reason === "invalid_repo_slug") return `${name} (invalid repo slug)`;
  if (p.reason === "future_timestamp") return `${name} (${finite(p.ageHours) ? `future timestamp ${Math.abs(p.ageHours)}h ahead` : "future timestamp"}${last})`;
  if (p.reason === "never_reported" || !nonNeg(p.ageHours)) return `${name} (never reported${last})`;
  return `${name} (${p.ageHours}h${last})`;
};

/** ADR-027 (GT-F.240) 26h Estate Daily Full-Scan Freshness Panel. Mission Control CSS only, escaped React text only. */
export function EstateFreshnessPanel({ summary }: { summary: EstateFreshnessSummary }) {
  const badge = overallBadge(summary);
  return (
    <section className="mc-table-wrap" aria-label="Estate daily full-scan freshness">
      <div className="mc-table-foot">
        <strong>Estate daily full-scan freshness ({summary.slaHours}h SLA)</strong>
        <StatusDot state={badge.state} label={badge.label} />
      </div>
      {summary.status === "alert" ? (
        <div className="mc-table-foot" role="alert">
          {summary.overdue.length > 0
            ? `Red alert: ${summary.overdueCount} platform(s) failed ${summary.slaHours}h SLA: ${summary.overdue.map(formatAlertItem).join(", ")}`
            : `Red alert: estate freshness check flagged an alert (${summary.slaHours}h SLA).`}
        </div>
      ) : null}
      {summary.status === "not_checked" ? (
        <p className="mc-table-empty" role="status">
          NOT CHECKED — estate daily full-scan freshness could not be verified ({summary.reason}). No platform is shown as fresh.
        </p>
      ) : (
        <div className="mc-table-scroll">
          <table className="mc-table">
            <thead><tr><th>Platform</th><th>Status</th><th data-num="">Age</th><th>Last accepted</th><th data-num="">Blocking</th></tr></thead>
            <tbody>
              {summary.platforms.map((p, idx) => {
                const rb = rowBadge(p);
                return (
                  <tr key={`${p.repo || "invalid"}-${idx}`}>
                    <td><code>{p.repo || "(invalid)"}</code></td>
                    <td><StatusDot state={rb.state} label={rb.label} /></td>
                    <td data-num="">{formatAge(p)}</td>
                    <td>{p.acceptedAt ?? (p.reason === "invalid_repo_slug" ? "invalid" : "never")}</td>
                    <td data-num="">{nonNeg(p.blockingCount) ? String(p.blockingCount) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="mc-table-foot">
        <span>{summary.checked ? `${summary.freshCount} / ${summary.totalCount} fresh within ${summary.slaHours}h SLA` : `Freshness SLA: ${summary.slaHours}h`}</span>
      </div>
    </section>
  );
}
