import { FREE_SUITE_RATE_LIMIT_MS, freeSuiteLimitWords } from "@/app/lib/free-suite-limit";

/**
 * The 429 body the playground routes answer with when OUR per-IP limiter
 * refuses. `code: "free_scan_limited"` is the closed code the page reads
 * (lib/scan-error.js) so it says "you can run one free scan every N seconds",
 * never that the git host is limiting reads (that is the separate `rate-limit`
 * code, from a failed repository read).
 */
export function visitorLimitBody(): { code: "free_scan_limited"; windowSeconds: number; error: string } {
  return {
    code: "free_scan_limited",
    windowSeconds: Math.round(FREE_SUITE_RATE_LIMIT_MS / 1000),
    error: `Too many free scans — wait and try again (${freeSuiteLimitWords()}).`,
  };
}
