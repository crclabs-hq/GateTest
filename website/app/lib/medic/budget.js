'use strict';
/**
 * Medic AI budget — the ONE module that says whether an AI-spending medic
 * rung may run (KI #119 rung a; Usage Doctrine Meter 3; Doctrine #4).
 *
 * Every number here is configuration. The two env names and the one
 * documented default are the whole surface:
 *
 *   GATETEST_MEDIC_DAILY_AI_BUDGET_USD   the medic's OWN daily cap on the
 *       platform key, in USD. Unset means the AI rungs are DISABLED — the
 *       medic never spends without an explicit cap (fail closed). Not a
 *       positive number means misconfigured, which also refuses.
 *   GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP  observed rows the surgeon takes
 *       per sweep. Optional; DEFAULT_SURGEON_MAX_PER_SWEEP below is the
 *       default (config-with-default, one named constant, not a literal
 *       scattered through the rung).
 *   GATETEST_MEDIC_SURGEON_REPO           `owner/repo` on Gluecron the
 *       surgeon proposes to. Optional; DEFAULT_SURGEON_REPO is the code of
 *       record (docs/handoff/LEDGER.json `codeOfRecord`).
 *
 * The gates, in the order the rung records them as its `skipped` reason:
 *   1. medic_controls key `surgeon` must be 'on' (default OFF — an
 *      AI-spending rung that opens PRs starts disarmed; lib/medic/store.js
 *      is the one definition of that control)
 *   2. checkServerSpend — the platform-wide Meter 3 ceiling
 *      (GATETEST_DAILY_API_BUDGET_USD, lib/server-spend-guard.js) must allow
 *   3. the medic's own daily cap above, measured against today's medic
 *      spend in the SAME ledger recordServerSpend writes to (usage_events,
 *      lib/usage-ledger.js), selected by the route prefix `medic:` — there
 *      is no second ledger
 */

const { surgeonEnabled } = require('./store');
const { SERVER_ACCOUNT_KEY, checkServerSpend } = require('../server-spend-guard');
const { summarizeUsage, startOfUtcDay } = require('../usage-ledger');

const MEDIC_DAILY_AI_BUDGET_ENV = 'GATETEST_MEDIC_DAILY_AI_BUDGET_USD';
const SURGEON_MAX_PER_SWEEP_ENV = 'GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP';
const SURGEON_REPO_ENV = 'GATETEST_MEDIC_SURGEON_REPO';

/** The documented default for GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP (a count of rows, not money). */
const DEFAULT_SURGEON_MAX_PER_SWEEP = 2;

/** The code of record on Gluecron; GATETEST_MEDIC_SURGEON_REPO overrides it. */
const DEFAULT_SURGEON_REPO = 'ccantynz/gatetest';

/** Every medic rung records its spend under a route starting with this. */
const MEDIC_ROUTE_PREFIX = 'medic:';
const SURGEON_ROUTE = `${MEDIC_ROUTE_PREFIX}surgeon`;

/** Reason strings the board shows — one definition, pinned by tests. */
const REASON_SURGEON_OFF = 'surgeon off';
const REASON_BUDGET_NOT_CONFIGURED = 'medic AI budget not configured';
const REASON_BUDGET_MISCONFIGURED = 'medic AI budget misconfigured';
const REASON_DAILY_CAP = 'medic daily cap';
const REASON_LEDGER_UNAVAILABLE = 'medic ledger unavailable';
const REASON_PER_SWEEP_MISCONFIGURED = 'per-sweep cap misconfigured';

function envString(env, name) {
  const raw = env && typeof env[name] === 'string' ? env[name].trim() : '';
  return raw;
}

/** Parse the medic's own daily cap. Empty/unset is "not configured", never zero. */
function medicDailyBudgetUsd(env) {
  const raw = envString(env, MEDIC_DAILY_AI_BUDGET_ENV);
  if (!raw) return { configured: false, valid: false, usd: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return { configured: true, valid: false, usd: null };
  return { configured: true, valid: true, usd: n };
}

/** The per-sweep row cap: the env when set and a positive integer, else the default. */
function surgeonMaxPerSweep(env) {
  const raw = envString(env, SURGEON_MAX_PER_SWEEP_ENV);
  if (!raw) return { ok: true, value: DEFAULT_SURGEON_MAX_PER_SWEEP, source: 'default' };
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return { ok: false, reason: REASON_PER_SWEEP_MISCONFIGURED, raw };
  return { ok: true, value: n, source: 'env' };
}

/** `{ owner, repo }` the surgeon proposes to. */
function surgeonRepo(env) {
  const raw = envString(env, SURGEON_REPO_ENV) || DEFAULT_SURGEON_REPO;
  const [owner, repo, ...rest] = raw.split('/');
  if (!owner || !repo || rest.length > 0) return { ok: false, reason: `${SURGEON_REPO_ENV} must be owner/repo, got ${raw}` };
  return { ok: true, owner, repo, slug: `${owner}/${repo}` };
}

/** Today's medic spend (UTC day), from the one ledger, medic routes only. */
async function medicSpentTodayUsd(sql, now) {
  const summary = await summarizeUsage(sql, SERVER_ACCOUNT_KEY, {
    from: startOfUtcDay(now),
    to: now,
    suitePrefix: MEDIC_ROUTE_PREFIX,
  });
  return Number(summary.totals.usdEstimated) || 0;
}

/**
 * May an AI-spending rung run right now? The three gates in order; the
 * first refusal is the answer, with the reason the board shows.
 *
 * @param {{ sql: Function, env: object, now: Date, spendGuard?: { checkServerSpend: Function } }} deps
 * @param {{ skipControl?: boolean }} [opts]  re-checks inside a sweep skip the control read
 * @returns {Promise<{ allowed: true, spentTodayUsd: number, capUsd: number } | { allowed: false, reason: string, detail?: object }>}
 */
async function aiRungGate(deps, { skipControl = false } = {}) {
  if (!skipControl) {
    const on = await surgeonEnabled(deps.sql);
    if (!on) return { allowed: false, reason: REASON_SURGEON_OFF };
  }

  const guard = deps.spendGuard && typeof deps.spendGuard.checkServerSpend === 'function'
    ? deps.spendGuard.checkServerSpend
    : checkServerSpend;
  const platform = await guard({ sql: deps.sql, now: deps.now });
  if (!platform.allowed) {
    return {
      allowed: false,
      reason: `platform ceiling: ${platform.reason}`,
      detail: { guard: platform.reason, spentMicros: platform.spentMicros, ceilingMicros: platform.ceilingMicros },
    };
  }

  const cap = medicDailyBudgetUsd(deps.env);
  if (!cap.configured) return { allowed: false, reason: REASON_BUDGET_NOT_CONFIGURED };
  if (!cap.valid) return { allowed: false, reason: REASON_BUDGET_MISCONFIGURED };

  let spentTodayUsd;
  try {
    spentTodayUsd = await medicSpentTodayUsd(deps.sql, deps.now);
  } catch (err) {
    // Cannot prove we are under the cap — fail closed, never spend blind.
    return {
      allowed: false,
      reason: REASON_LEDGER_UNAVAILABLE,
      detail: { error: err instanceof Error ? err.message : String(err) },
    };
  }
  if (spentTodayUsd >= cap.usd) {
    return { allowed: false, reason: REASON_DAILY_CAP, detail: { spentTodayUsd, capUsd: cap.usd } };
  }
  return { allowed: true, spentTodayUsd, capUsd: cap.usd };
}

module.exports = {
  MEDIC_DAILY_AI_BUDGET_ENV,
  SURGEON_MAX_PER_SWEEP_ENV,
  SURGEON_REPO_ENV,
  DEFAULT_SURGEON_MAX_PER_SWEEP,
  DEFAULT_SURGEON_REPO,
  MEDIC_ROUTE_PREFIX,
  SURGEON_ROUTE,
  REASON_SURGEON_OFF,
  REASON_BUDGET_NOT_CONFIGURED,
  REASON_BUDGET_MISCONFIGURED,
  REASON_DAILY_CAP,
  REASON_LEDGER_UNAVAILABLE,
  REASON_PER_SWEEP_MISCONFIGURED,
  medicDailyBudgetUsd,
  surgeonMaxPerSweep,
  surgeonRepo,
  medicSpentTodayUsd,
  aiRungGate,
};
