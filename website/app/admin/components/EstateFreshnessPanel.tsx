import type { EstateFreshnessSummary, EstatePlatformFreshness } from "@/app/lib/control/read/estate-freshness";
import { StatusDot } from "../(console)/_ui/StatusDot";
import type { TileState } from "../(console)/_ui/states";

const overallBadge = (s: EstateFreshnessSummary): { state: TileState; label: string } =>
  s.status === "ok" ? { state: "LIVE", label: `FRESH (< ${s.slaHours}h)` }
    : s.status === "alert" ? { state: "FLAGGED", label: `RED ALERT (${s.overdueCount} overdue)` }
      : { state: "NOT CHECKED", label: "NOT CHECKED" };

const rowBadge = (p: EstatePlatformFreshness): { state: TileState; label: string } =>
  p.status === "ok" ? { state: "LIVE", label: "FRESH" } : { state: "FLAGGED", label: p.reason === "never_reported" ? "MISSING" : "OVERDUE" };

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
          Red alert: {summary.overdueCount} platform(s) exceed {summary.slaHours}h SLA:{" "}
          {summary.overdue.map((p) => `${p.repo} (${p.ageHours !== null ? `${p.ageHours}h, last ${p.acceptedAt}` : "never reported"})`).join(", ")}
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
              {summary.platforms.map((p) => {
                const rb = rowBadge(p);
                return (
                  <tr key={p.repo}>
                    <td><code>{p.repo}</code></td>
                    <td><StatusDot state={rb.state} label={rb.label} /></td>
                    <td data-num="">{p.ageHours !== null ? `${p.ageHours}h` : "never"}</td>
                    <td>{p.acceptedAt ?? "never"}</td>
                    <td data-num="">{p.blockingCount !== null ? String(p.blockingCount) : "—"}</td>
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
