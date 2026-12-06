'use strict';

/**
 * Feedback escalation — turns a stored "down" event into a Merjax issue on
 * `ccantynz/gatetest` through `HostBridge`, so bad feedback reaches us before
 * it reaches a review site (Craig 2026-09-16; GT-F.141).
 *
 * Host-agnostic core module (zero `website/` imports) so both CLI/tests and
 * the thin `website/app/lib/feedback-escalation.js` shim share one definition.
 */

const { siteUrl } = require('../../lib/site-url');
const { loggedFailure } = require('../../lib/api-error');
const { merjaxEnv, gitHostBaseUrl } = require('./git-host-config');
const { inspectEnvValue } = require('./env-placeholder');
const { createBridge } = require('./host-bridge');
require('./gluecron-bridge'); // retired-ok: canonical HostBridge module file name

/** HostBridge name that owns feedback escalation. */
const FEEDBACK_HOST = 'gluecron'; // retired-ok: HostBridge registry key for Merjax
/** The repository feedback issues land in. One definition — import it. */
const FEEDBACK_REPO = Object.freeze({ owner: 'ccantynz', repo: 'gatetest' });
const LABELS = Object.freeze({ feedback: 'customer-feedback', falsePositive: 'false-positive' });
const DEDUPE_DAYS = 7;
const NOT_CONFIGURED_REASON = 'no git host credential configured';

function normalizeValidToken(raw, name = 'MERJAX_FEEDBACK_TOKEN') {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !inspectEnvValue(name, trimmed).ok) return null;
  return trimmed;
}

/**
 * Resolve the Merjax escalation token from GateTest's vault-rendered
 * environment (ADR-007). Template / elided / whitespace values count as unset.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ token: string | null, source: string | null }}
 */
function resolveFeedbackToken(env = process.env) {
  const candidates = [
    ['MERJAX_FEEDBACK_TOKEN', merjaxEnv('FEEDBACK_TOKEN', env)],
    ['MERJAX_API_TOKEN', merjaxEnv('API_TOKEN', env)],
    ['MERJAX_TOKEN', merjaxEnv('TOKEN', env)],
  ];
  for (const [name, raw] of candidates) {
    const valid = normalizeValidToken(raw, name);
    if (valid) return { token: valid, source: name };
  }
  return { token: null, source: null };
}

/**
 * Construct a HostBridge instance for feedback escalation (single-attempt,
 * bounded timeout so synchronous `/api/feedback` never hangs on retries), or
 * return null when no valid credential is available.
 *
 * @param {{ token?: string|null, baseUrl?: string, fetchImpl?: Function, env?: Record<string, string|undefined>, timeoutMs?: number }} [opts]
 */
function createFeedbackBridge({ token, baseUrl, fetchImpl, env, timeoutMs } = {}) {
  const resolved = token === undefined
    ? resolveFeedbackToken(env).token
    : normalizeValidToken(token);
  if (!resolved) return null;
  return createBridge(FEEDBACK_HOST, {
    token: resolved,
    baseUrl: baseUrl || gitHostBaseUrl(env),
    noRetry: true,
    ...(Number.isInteger(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

function resolveBridge({ bridge, token, baseUrl, fetchImpl, env, timeoutMs } = {}) {
  if (bridge) {
    if (token !== undefined && !normalizeValidToken(token)) return null;
    if (bridge.options && Object.prototype.hasOwnProperty.call(bridge.options, 'token')) {
      if (!normalizeValidToken(bridge.options.token)) return null;
    }
    if (Object.prototype.hasOwnProperty.call(bridge, 'token')) {
      if (!normalizeValidToken(bridge.token)) return null;
    }
    return bridge;
  }
  return createFeedbackBridge({ token, baseUrl, fetchImpl, env, timeoutMs });
}

/**
 * Pure: what, if anything, should happen for this event.
 *
 * @param {{ rating: string, text?: string|null, surface: string, tier?: string|null, rule?: string|null }} event
 * @param {{ issueNumber: number } | null} [priorOpenIssue]  an open issue already tracking this rule
 * @returns {{ kind: 'none', reason: string } | { kind: 'issue'|'comment', title: string, label: string, issueNumber?: number }}
 */
function escalationDecision(event, priorOpenIssue = null) {
  if (!event || event.rating !== 'down') return { kind: 'none', reason: 'rating is not down' };
  if (event.surface === 'finding' && event.rule) {
    const title = `Possible false positive: ${event.rule}`;
    if (priorOpenIssue && Number.isInteger(priorOpenIssue.issueNumber) && priorOpenIssue.issueNumber > 0) {
      return { kind: 'comment', title, label: LABELS.falsePositive, issueNumber: priorOpenIssue.issueNumber };
    }
    return { kind: 'issue', title, label: LABELS.falsePositive };
  }
  if (!event.text) return { kind: 'none', reason: 'down rating without text' };
  return {
    kind: 'issue',
    title: `Customer feedback: ${event.surface} ${event.tier || 'untiered'}`,
    label: LABELS.feedback,
  };
}

/** Markdown body for the issue or comment. `text` is already redacted. */
function composeIssueBody(event, rowId) {
  const lines = [
    `- Surface: \`${event.surface}\``,
    `- Tier: \`${event.tier || 'untiered'}\``,
    `- Page: \`${event.page || 'unknown'}\``,
    `- Scan id: \`${event.scanId || 'none'}\``,
  ];
  if (event.rule) lines.push(`- Rule: \`${event.rule}\``);
  lines.push('', '**What the customer said** (redacted before storage):', '');
  lines.push(event.text ? `> ${event.text.replace(/\n/g, '\n> ')}` : '> (no text)');
  lines.push('', `Triage: ${siteUrl('/admin/feedback')}${rowId ? ` (row ${rowId})` : ''}`);
  return lines.join('\n');
}

/**
 * Is the issue a prior escalation pointed at still open? Closed issues are
 * not commented on — a fresh issue is the right signal that it came back.
 */
async function isIssueOpen({ token, fetchImpl, bridge, baseUrl, env, issueNumber }) {
  const num = Number(issueNumber);
  if (!Number.isInteger(num) || num <= 0) return false;
  const hostBridge = resolveBridge({ bridge, token, baseUrl, fetchImpl, env });
  if (!hostBridge) return false;
  try {
    const data = await hostBridge.getIssue(FEEDBACK_REPO.owner, FEEDBACK_REPO.repo, num);
    return Boolean(data && data.state === 'open');
  } catch (err) {
    const statusCode = err && (err.statusCode || err.status);
    if (statusCode !== 404) {
      loggedFailure('feedback-escalation:isIssueOpen', err, 'git host issue lookup failed');
    }
    return false;
  }
}

function notCheckedOutcome(reason, extra = {}) {
  return { status: 'not_checked', checked: false, escalated: false, ...extra, reason };
}

function escalationErrorOutcome(err) {
  const statusCode = err && (err.statusCode || err.status);
  if (statusCode === 401 || statusCode === 403) {
    return notCheckedOutcome(`git host refused the credential (${statusCode})`, { credentialRefused: true });
  }
  if (typeof statusCode === 'number') {
    return notCheckedOutcome(`git host returned ${statusCode}`);
  }
  return notCheckedOutcome(loggedFailure('feedback-escalation', err, 'git host request failed'));
}

/**
 * Carry out a decision against Merjax via HostBridge.
 *
 * @returns {Promise<{ status: 'escalated'|'skipped'|'not_checked', checked: boolean, escalated: boolean, kind?: string, credentialRefused?: boolean, reason?: string, issueNumber?: number, ref?: string|null }>}
 */
async function escalate({ decision, event, rowId, token, fetchImpl, bridge, baseUrl, env, timeoutMs }) {
  if (!decision || decision.kind === 'none') {
    return { status: 'skipped', checked: true, escalated: false, reason: (decision && decision.reason) || 'nothing to escalate' };
  }
  const hostBridge = resolveBridge({ bridge, token, baseUrl, fetchImpl, env, timeoutMs });
  if (!hostBridge) return notCheckedOutcome(NOT_CONFIGURED_REASON);
  const body = composeIssueBody(event, rowId);
  try {
    if (decision.kind === 'comment') {
      const num = Number(decision.issueNumber);
      if (!Number.isInteger(num) || num <= 0) return notCheckedOutcome('invalid issue number for comment');
      const data = await hostBridge.addIssueComment(FEEDBACK_REPO.owner, FEEDBACK_REPO.repo, num, `Reported again.\n\n${body}`);
      return { status: 'escalated', checked: true, escalated: true, kind: 'comment', issueNumber: num, ref: (data && (data.html_url || data.url)) || null };
    }
    const data = await hostBridge.createIssue(FEEDBACK_REPO.owner, FEEDBACK_REPO.repo, { title: decision.title, body, labels: [decision.label] });
    const issueNumber = data && typeof data.number === 'number' ? data.number : Number(data && data.number);
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
      return notCheckedOutcome('git host returned an invalid issue number');
    }
    return { status: 'escalated', checked: true, escalated: true, kind: 'issue', issueNumber, ref: (data && (data.html_url || data.url)) || null };
  } catch (err) {
    return escalationErrorOutcome(err);
  }
}

module.exports = {
  FEEDBACK_HOST,
  FEEDBACK_REPO,
  LABELS,
  DEDUPE_DAYS,
  NOT_CONFIGURED_REASON,
  resolveFeedbackToken,
  createFeedbackBridge,
  escalationDecision,
  composeIssueBody,
  isIssueOpen,
  escalate,
};
