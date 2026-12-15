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
const finiteNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const nonNegFinite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const posFinite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

const notCheckedSummary = (reason: string, maxAgeMs = ESTATE_FRESHNESS_MAX_AGE_MS): EstateFreshnessSummary => ({
  status: "not_checked", checked: false, slaHours: ESTATE_FRESH_HOURS, maxAgeMs: posFinite(maxAgeMs) ?? ESTATE_FRESHNESS_MAX_AGE_MS,
  totalCount: 0, freshCount: 0, overdueCount: 0, overdueRepos: [], overdue: [], platforms: [],
  reason: SAFE_REASONS.has(reason) ? reason : "estate_freshness_unreadable",
});

export async function readEstateFreshnessSummary(
  sql: Sql | null | undefined,
  opts: { expectedRepos?: string[]; now?: number | Date | string; maxAgeMs?: number } = {},
): Promise<EstateFreshnessSummary> {
  if (opts.maxAgeMs !== undefined && posFinite(opts.maxAgeMs) === null) return notCheckedSummary("invalid_max_age");
  const maxAgeMs = opts.maxAgeMs !== undefined ? opts.maxAgeMs : ESTATE_FRESHNESS_MAX_AGE_MS;
  if (typeof sql !== "function") return notCheckedSummary("intake_store_unreadable", maxAgeMs);
  try {
    const raw = await estateIntakeStore.readEstateFreshness({ sql, expectedRepos: opts.expectedRepos, now: opts.now, maxAgeMs });
    if (!raw || (raw.status !== "green" && raw.status !== "red") || raw.checked !== true || !Array.isArray(raw.platforms) || raw.platforms.length === 0) {
      return notCheckedSummary(typeof raw?.reason === "string" ? raw.reason : "intake_store_unreadable", maxAgeMs);
    }
    const platforms: EstatePlatformFreshness[] = raw.platforms.map((p) => ({
      repo: String(p.repo ?? ""), status: p.status === "green" ? "ok" : "alert", reason: String(p.reason || "unknown"),
      ageHours: finiteNum(p.ageHours), acceptedAt: nonEmptyStr(p.acceptedAt), commitSha: nonEmptyStr(p.commitSha),
      blockingCount: nonNegFinite(p.blockingCount), findingsCount: nonNegFinite(p.findingsCount), gateStatus: nonEmptyStr(p.gateStatus),
    }));
    const overdue = platforms.filter((p) => p.status !== "ok");
    const status: EstateFreshnessStatus = raw.status === "green" && overdue.length === 0 ? "ok" : "alert";
    const resolvedMaxAgeMs = ("maxAgeMs" in raw ? posFinite(raw.maxAgeMs) : null) ?? maxAgeMs;
    return {
      status, checked: true, slaHours: ESTATE_FRESH_HOURS, maxAgeMs: resolvedMaxAgeMs,
      totalCount: platforms.length, freshCount: platforms.length - overdue.length, overdueCount: overdue.length,
      overdueRepos: overdue.map((p) => p.repo), overdue, platforms, reason: status === "ok" ? "all_platforms_fresh" : "stale_platforms_present",
    };
  } catch (err) {
    return notCheckedSummary(logFailure("estate_freshness_unreadable", err), maxAgeMs);
  }
}
