/**
 * The per-IP limit on the free, unauthenticated free-suite routes —
 * POST /api/playground/scan, POST /api/playground/scan/stream and
 * POST /api/scan/preview. One definition (Doctrine #4): the window is
 * `PRESETS.freeSuite` in lib/rate-limit.js, the shared limiter every other
 * hot route uses.
 *
 * Why (onboarding PR 12 review, 2026-10-16): every free-suite request makes a
 * temp workspace, writes up to 60 files, spawns git six times
 * (cli-engine-runner.js seedGitRepo) and runs the engine for up to 50 s on
 * the production web process. The preview carried a private 1-per-10-s Map;
 * /playground moved onto the engine with no limit at all.
 *
 * Each route builds its own guard at module scope, so the state lasts across
 * requests in one warm process and a visitor on /playground does not spend
 * an MCP client's preview allowance. In-process only: a restart resets it,
 * the same trade the shared limiter documents.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createLimiter, PRESETS } = require("@lib/rate-limit") as {
  createLimiter: (opts: { windowMs: number; maxRequests: number }) => {
    guard: (req: unknown) => Promise<FreeSuiteLimit>;
  };
  PRESETS: Record<string, { windowMs: number; maxRequests: number }>;
};

export interface FreeSuiteLimit {
  allowed: boolean;
  status?: number;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}

/** The free-suite window in milliseconds, for copy ("1 per 10 s per IP"). */
export const FREE_SUITE_RATE_LIMIT_MS: number = PRESETS.freeSuite.windowMs;

/** Requests allowed per window per IP. */
export const FREE_SUITE_RATE_LIMIT_MAX: number = PRESETS.freeSuite.maxRequests;

/** A fresh per-IP guard for one route (call once, at module scope). */
export function createFreeSuiteGuard(): (req: unknown) => Promise<FreeSuiteLimit> {
  return createLimiter(PRESETS.freeSuite).guard;
}

/** "1 free scan per 10 seconds per IP" — the limit in the reader's words. */
export function freeSuiteLimitWords(): string {
  const seconds = Math.round(FREE_SUITE_RATE_LIMIT_MS / 1000);
  const scans = FREE_SUITE_RATE_LIMIT_MAX === 1 ? "scan" : "scans";
  return `${FREE_SUITE_RATE_LIMIT_MAX} free ${scans} per ${seconds} seconds per IP`;
}
