/** Mission Control read model for ADR-027 daily estate full-scan freshness (GT-F.240). Pure read-only, three-state honest. */
import * as estateIntakeStore from "@/app/lib/estate-intake-store";
import { logFailure, type Sql } from "../contracts";

export const ESTATE_FRESH_HOURS: number = estateIntakeStore.ESTATE_FRESH_HOURS;
export const ESTATE_FRESHNESS_MAX_AGE_MS: number = estateIntakeStore.ESTATE_FRESHNESS_MAX_AGE_MS;

export type EstateFreshnessStatus = "ok" | "alert" | "not_checked";
export interface EstatePlatformFreshness {
  repo: string; status: "ok" | "alert"; reason: string; ageHours: number | null;
  acceptedAt: string | null; commitSha: string | null; blockingCount: number | null;
  findingsCount: number | null; gateStatus: string | null;
}
export interface EstateFreshnessSummary {
  status: EstateFreshnessStatus; checked: boolean; slaHours: number; maxAgeMs: number;
  totalCount: number; freshCount: number; overdueCount: number;
  overdueRepos: string[]; overdue: EstatePlatformFreshness[]; platforms: EstatePlatformFreshness[]; reason: string;
}

const SAFE_REASONS = new Set([
  "all_platforms_fresh", "stale_platforms_present", "intake_store_unreadable",
  "no_expected_repos", "invalid_max_age", "invalid_clock", "estate_freshness_unreadable",
]);
const notCheckedSummary = (reason: string, maxAgeMs = ESTATE_FRESHNESS_MAX_AGE_MS): EstateFreshnessSummary => ({
  status: "not_checked", checked: false, slaHours: ESTATE_FRESH_HOURS, maxAgeMs,
  totalCount: 0, freshCount: 0, overdueCount: 0, overdueRepos: [], overdue: [], platforms: [],
  reason: SAFE_REASONS.has(reason) ? reason : "estate_freshness_unreadable",
});

export async function readEstateFreshnessSummary(
  sql: Sql | null | undefined,
  opts: { expectedRepos?: string[]; now?: number | Date | string; maxAgeMs?: number } = {},
): Promise<EstateFreshnessSummary> {
  const maxAgeMs = opts.maxAgeMs !== undefined ? opts.maxAgeMs : ESTATE_FRESHNESS_MAX_AGE_MS;
  if (typeof sql !== "function") return notCheckedSummary("intake_store_unreadable", maxAgeMs);
  try {
    const raw = await estateIntakeStore.readEstateFreshness({ sql, expectedRepos: opts.expectedRepos, now: opts.now, maxAgeMs });
    if (!raw || raw.status === "not_checked" || raw.checked !== true || !Array.isArray(raw.platforms) || raw.platforms.length === 0) {
      return notCheckedSummary(typeof raw?.reason === "string" ? raw.reason : "intake_store_unreadable", maxAgeMs);
    }
    const platforms: EstatePlatformFreshness[] = raw.platforms.map((p) => ({
      repo: String(p.repo), status: p.status === "green" ? "ok" : "alert", reason: String(p.reason || "unknown"),
      ageHours: typeof p.ageHours === "number" ? p.ageHours : null, acceptedAt: typeof p.acceptedAt === "string" ? p.acceptedAt : null,
      commitSha: typeof p.commitSha === "string" ? p.commitSha : null, blockingCount: typeof p.blockingCount === "number" ? p.blockingCount : null,
      findingsCount: typeof p.findingsCount === "number" ? p.findingsCount : null, gateStatus: typeof p.gateStatus === "string" ? p.gateStatus : null,
    }));
    const overdue = platforms.filter((p) => p.status !== "ok");
    const status: EstateFreshnessStatus = overdue.length === 0 ? "ok" : "alert";
    const resolvedMaxAgeMs = "maxAgeMs" in raw && typeof raw.maxAgeMs === "number" ? raw.maxAgeMs : maxAgeMs;
    return {
      status, checked: true, slaHours: ESTATE_FRESH_HOURS, maxAgeMs: resolvedMaxAgeMs,
      totalCount: platforms.length, freshCount: platforms.length - overdue.length, overdueCount: overdue.length,
      overdueRepos: overdue.map((p) => p.repo), overdue, platforms, reason: status === "ok" ? "all_platforms_fresh" : "stale_platforms_present",
    };
  } catch (err) {
    return notCheckedSummary(logFailure("estate_freshness_unreadable", err), maxAgeMs);
  }
}
