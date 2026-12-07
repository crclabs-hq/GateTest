'use strict';

/**
 * Forensic ($399) repo deliverable: per-finding AI diagnosis + the CTO
 * executive summary, committed to the fix PR next to the CISO report, plus
 * spend-guarded, secret-screened, metered second-opinion verification (GT-F.104).
 *
 * Fail-soft by contract: the fixes already shipped, so an AI failure here
 * returns { ok:false, reason } for the PR advisory, never throws.
 */

const { diagnoseFindings, renderDiagnosesReport } = require('./nuclear-diagnoser');
const { composeExecutiveSummary, renderExecutiveSummary } = require('./executive-summary');
const {
  DEFAULT_MAX_ESTIMATED_CENTS,
  DEFAULT_TIMEOUT_MS,
  evaluateSecondOpinionEligibility,
  runGuardedSecondOpinion,
} = require('../../../src/core/forensic-second-opinion-guard');
const { reserveServerSpend, settleServerSpend, releaseServerSpend, recordServerSpend, isPaidRun } = require('./server-spend-guard');

const SECOND_OPINION_COPY = Object.freeze({
  completed: 'verified',
  budget_exhausted: 'not checked: daily AI budget reached',
  budget_unreadable: 'not checked: daily AI budget could not be read',
  per_call_ceiling_exceeded: 'blocked: per-call cost ceiling exceeded',
  provider_not_allowed: 'blocked: second-opinion provider is not allowed',
  raw_secret_in_prompt: 'blocked: raw credential detected in finding context',
  model_timeout: 'not checked: second-opinion review timed out',
  model_error: 'not checked: second-opinion review did not complete',
  settlement_failed: 'not checked: usage settlement failed',
  metering_failed: 'not checked: usage metering failed',
});

/** @param {string} [scanDate] YYYY-MM-DD; today when omitted */
function forensicReportPath(scanDate) {
  const d = scanDate || new Date().toISOString().slice(0, 10);
  return `gatetest-reports/forensic-diagnosis-${d}.md`;
}

function parseNonNegativeNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function buildDefaultSpendAdapters({ sql, isCustomerKey = false, route = 'forensic:second-opinion' } = {}) {
  let seq = 0;
  const active = new Map();
  let lastSettled = null;
  return {
    reserveFn: async ({ estimatedCents, model }) => {
      if (isCustomerKey || isPaidRun()) {
        seq += 1;
        return { allowed: true, reservationId: `so-bypass-${seq}` };
      }
      const res = await reserveServerSpend({
        sql, route, model,
        estimatedCostUsd: Math.max(0.000001, Number(estimatedCents) / 100),
        isCustomerKey: Boolean(isCustomerKey),
      });
      if (!res.allowed) {
        return {
          allowed: false,
          status: res.reason === 'daily-budget-reached' ? 'BLOCKED' : 'NOT CHECKED',
          reason: res.reason === 'daily-budget-reached' ? 'budget_exhausted' : 'budget_unreadable',
        };
      }
      if (res.reserved) {
        active.set(res.reservationId, res);
        return { allowed: true, reservationId: res.reservationId };
      }
      seq += 1;
      return { allowed: true, reservationId: `so-unconfigured-${seq}` };
    },
    settleFn: async ({ reservationId, model, tokensIn, tokensOut, actualCents } = {}) => {
      const held = active.get(reservationId);
      if (!held) return { settled: true };
      active.delete(reservationId);
      lastSettled = null;
      const actualCentsNum = parseNonNegativeNumber(actualCents);
      const settlement = await settleServerSpend(held, {
        sql, route, model, inputTokens: tokensIn, outputTokens: tokensOut,
        actualCostUsd: actualCentsNum !== null ? actualCentsNum / 100 : undefined,
        isCustomerKey: Boolean(isCustomerKey),
      });
      if (!settlement || !settlement.settled) {
        throw new Error('spend settlement failed');
      }
      lastSettled = settlement;
      return { settled: true };
    },
    releaseFn: async ({ reservationId } = {}) => {
      const held = active.get(reservationId);
      if (!held) return { released: true };
      active.delete(reservationId);
      await releaseServerSpend(held, { sql, reason: 'second-opinion-aborted' });
      return { released: true };
    },
    recordUsageFn: async (usage) => {
      if (isCustomerKey) return { recorded: false, reason: 'byok' };
      if (isPaidRun()) return { recorded: false, reason: 'paid-run' };
      if (lastSettled && lastSettled.settled) {
        const receipt = lastSettled;
        lastSettled = null;
        return { recorded: true, id: receipt.id, usdEstimated: receipt.usdEstimated };
      }
      return recordServerSpend({
        sql, route, model: usage.model, inputTokens: usage.tokensIn,
        outputTokens: usage.tokensOut, isCustomerKey: Boolean(isCustomerKey),
      });
    },
  };
}

/**
 * Run a single spend-guarded, secret-screened, metered second-opinion call (GT-F.104).
 */
async function requestGuardedSecondOpinion(opts = {}) {
  const adapters = buildDefaultSpendAdapters({
    sql: opts.sql,
    isCustomerKey: Boolean(opts.isCustomerKey),
    route: opts.route || 'forensic:second-opinion',
  });
  return runGuardedSecondOpinion({
    finding: opts.finding,
    prompt: opts.prompt,
    provider: opts.provider,
    model: opts.model,
    estimatedCents: opts.estimatedCents ?? DEFAULT_MAX_ESTIMATED_CENTS,
    maxEstimatedCents: opts.maxEstimatedCents ?? DEFAULT_MAX_ESTIMATED_CENTS,
    allowedProviders: opts.allowedProviders,
    budgetSnapshot: opts.budgetSnapshot,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    reserveFn: opts.reserveFn || adapters.reserveFn,
    settleFn: opts.settleFn || adapters.settleFn,
    releaseFn: opts.releaseFn || adapters.releaseFn,
    recordUsageFn: opts.recordUsageFn || adapters.recordUsageFn,
    callModelFn: opts.callModelFn,
  });
}

function renderSecondOpinionSection(secondOpinionSummary) {
  if (!secondOpinionSummary || secondOpinionSummary.outcomes.length === 0) return '';
  const lines = [
    '## Second-Opinion Verification',
    '',
    `Status: ${secondOpinionSummary.status} (${secondOpinionSummary.completed} completed, ${secondOpinionSummary.blocked} blocked, ${secondOpinionSummary.notChecked} not checked).`,
    '',
  ];
  for (const item of secondOpinionSummary.outcomes) {
    const label = SECOND_OPINION_COPY[item.reason] || 'not checked: second-opinion review did not complete';
    lines.push(`- ${item.findingId}: ${item.status} — ${label}`);
  }
  return `\n\n${lines.join('\n')}`;
}

async function runSecondOpinionPass(list, cfg) {
  const limit = Number.isInteger(cfg.maxFindings) && cfg.maxFindings > 0 ? cfg.maxFindings : 3;
  const targets = list.slice(0, limit);
  const outcomes = [];
  let completed = 0;
  let blocked = 0;
  let notChecked = 0;
  for (let i = 0; i < targets.length; i += 1) {
    const finding = targets[i];
    const findingId = (finding && typeof finding.id === 'string' && finding.id.trim()) || `finding-${i + 1}`;
    const prompt = typeof cfg.buildPrompt === 'function'
      ? cfg.buildPrompt(finding)
      : `Verify forensic finding in ${cfg.hostname || 'repo'}: ${finding && finding.detail ? finding.detail : ''}`;
    if (cfg.budgetSnapshot !== undefined) {
      const eligibility = evaluateSecondOpinionEligibility({
        finding,
        budgetSnapshot: cfg.budgetSnapshot,
        maxEstimatedCents: cfg.maxEstimatedCents ?? DEFAULT_MAX_ESTIMATED_CENTS,
        allowedProviders: cfg.allowedProviders,
        provider: cfg.provider,
        estimatedCents: cfg.estimatedCents,
      });
      if (!eligibility.allowed) {
        if (eligibility.status === 'BLOCKED') blocked += 1;
        else notChecked += 1;
        const code = Object.keys(SECOND_OPINION_COPY).find((k) => k === eligibility.reason) || 'budget_unreadable';
        outcomes.push({ findingId, ok: false, status: eligibility.status, reason: code, modelCalled: false });
        continue;
      }
    }
    const res = await requestGuardedSecondOpinion({
      ...cfg,
      finding: { ...finding, id: findingId },
      prompt,
    });
    if (res.status === 'PASSED') completed += 1;
    else if (res.status === 'BLOCKED') blocked += 1;
    else notChecked += 1;
    outcomes.push({ findingId, ...res });
  }
  const status = notChecked > 0 ? 'NOT CHECKED' : (blocked > 0 && completed === 0 ? 'BLOCKED' : 'PASSED');
  return { status, attempted: targets.length, completed, blocked, notChecked, outcomes };
}

/**
 * @param {object} opts
 * @param {Array<{detail:string,module?:string,severity?:string,id?:string}>} opts.findings
 * @param {Array<{title:string,severity:string,impact:string}>} [opts.chains]
 * @param {string} opts.hostname   owner/repo
 * @param {(prompt:string)=>Promise<string>} opts.askClaude
 * @param {object} [opts.secondOpinion]  optional guarded second-opinion config (GT-F.104)
 * @returns {Promise<{ok: true, diagnosed: number, skipped: number, executiveSummary: boolean, markdown: string, summary?: string, secondOpinion?: unknown} | {ok: false, reason: string}>}
 */
async function buildForensicRepoReport({ findings, chains = [], hostname, askClaude, secondOpinion }) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.length === 0) {
    return {
      ok: true,
      diagnosed: 0,
      skipped: 0,
      executiveSummary: false,
      markdown: '## GateTest Forensic Diagnosis Report\n\nNo error or warning findings to diagnose. All scanned modules passed.\n',
    };
  }
  let diag;
  try {
    diag = await diagnoseFindings({ findings: list, hostname, askClaudeForDiagnosis: askClaude });
  } catch (err) {
    console.error('[forensic-repo-report] diagnosis failed:', err && err.message ? err.message : String(err));
    return { ok: false, reason: 'the forensic diagnosis did not complete' };
  }
  let exec;
  try {
    exec = await composeExecutiveSummary({ topFindings: list.slice(0, 10), chains, hostname, askClaudeForSummary: askClaude });
  } catch (err) {
    console.error('[forensic-repo-report] executive summary failed:', err && err.message ? err.message : String(err));
    exec = { ok: false, sections: null, reason: 'the executive summary did not complete' };
  }
  const diagnosed = diag.diagnoses.filter((d) => d.ok).length;
  const secondOpinionResult = secondOpinion && secondOpinion.enabled
    ? await runSecondOpinionPass(list, { ...secondOpinion, hostname })
    : undefined;
  return {
    ok: true,
    diagnosed,
    skipped: diag.diagnoses.length - diagnosed,
    executiveSummary: Boolean(exec && exec.ok),
    summary: diag.summary,
    ...(secondOpinionResult ? { secondOpinion: secondOpinionResult } : {}),
    // Executive first (the CTO read), then the technical detail, then guarded second-opinion status.
    markdown: `${renderExecutiveSummary(exec, { hostname })}\n\n${renderDiagnosesReport(diag.diagnoses, diag.summary)}${renderSecondOpinionSection(secondOpinionResult)}\n`,
  };
}

module.exports = {
  buildForensicRepoReport,
  forensicReportPath,
  requestGuardedSecondOpinion,
  evaluateSecondOpinionEligibility,
};
