/**
 * Feedback escalation — turns a stored "down" event into a Merjax issue on
 * `ccantynz/gatetest` through `HostBridge`, so bad feedback reaches us before
 * it reaches a review site (Craig 2026-09-16; GT-F.141).
 *
 * Decision table (tests/feedback-loop.test.js holds every row):
 *   up                                → none
 *   down, no text                     → none (nothing to act on)
 *   down + text                       → issue  "Customer feedback: <surface> <tier>"   label customer-feedback
 *   finding surface + rule            → issue  "Possible false positive: <rule>"        label false-positive
 *   finding, same rule, open issue    → comment on that issue instead (7-day lookback
 *                                       in feedback_events, then the issue must still be open)
 *
 * Host & credential model (GT-F.141, ADR-007):
 *   - All host I/O goes through `HostBridge` (`createBridge(FEEDBACK_HOST, ...)`),
 *     or an injected bridge / fetchImpl for deterministic unit tests.
 *   - The token is a GateTest vault secret rendered into the web unit's env
 *     file (`MERJAX_FEEDBACK_TOKEN`, falling back to `MERJAX_API_TOKEN` /
 *     `MERJAX_TOKEN`, with legacy aliases resolved by `git-host-config.js`).
 *   - When no valid token is configured, escalation makes zero outbound calls
 *     and returns an explicit three-state NOT CHECKED result
 *     (`{ status: 'not_checked', checked: false, escalated: false, reason }`)
 *     instead of throwing or pretending escalation succeeded.
 */

'use strict';

const { siteUrl } = require('./site-url');
const { loggedFailure } = require('./api-error');
const { merjaxEnv, gitHostBaseUrl } = require('./git-host-config');
const { inspectEnvValue } = require('./env-placeholder');
const { createBridge } = require('../../../src/core/host-bridge');
require('../../../src/core/gluecron-bridge'); // retired-ok: canonical HostBridge module file name

/** HostBridge name that owns feedback escalation. */
const FEEDBACK_HOST = 'gluecron'; // retired-ok: HostBridge registry key for Merjax
/** The repository feedback issues land in. One definition — import it. */
const FEEDBACK_REPO = Object.freeze({ owner: 'ccantynz', repo: 'gatetest' });
const LABELS = Object.freeze({ feedback: 'customer-feedback', falsePositive: 'false-positive' });
const DEDUPE_DAYS = 7;
const NOT_CONFIGURED_REASON = 'no git host credential configured';

/**
 * Resolve the Merjax escalation token from GateTest's vault-rendered
 * environment (ADR-007). Placeholder / elided values are treated as unset.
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
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || !inspectEnvValue(name, trimmed).ok) continue;
    return { token: trimmed, source: name };
  }
  return { token: null, source: null };
}

/**
 * Construct a HostBridge instance for feedback escalation, or return null when
 * no credential is available.
 *
 * @param {{ token?: string|null, baseUrl?: string, fetchImpl?: Function, env?: Record<string, string|undefined> }} [opts]
 */
function createFeedbackBridge({ token, baseUrl, fetchImpl, env } = {}) {
  const resolved = token === undefined
    ? resolveFeedbackToken(env).token
    : (typeof token === 'string' && token.trim() ? token.trim() : null);
  if (!resolved) return null;
  return createBridge(FEEDBACK_HOST, {
    token: resolved,
    baseUrl: baseUrl || gitHostBaseUrl(env),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

function resolveBridge({ bridge, token, baseUrl, fetchImpl, env } = {}) {
  if (bridge) {
    if (token === null || token === '') return null;
    if (bridge.options && (bridge.options.token === null || bridge.options.token === '')) return null;
    if (Object.prototype.hasOwnProperty.call(bridge, 'token') && !bridge.token) return null;
    return bridge;
  }
  return createFeedbackBridge({ token, baseUrl, fetchImpl, env });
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
    if (priorOpenIssue && priorOpenIssue.issueNumber) {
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
  const hostBridge = resolveBridge({ bridge, token, baseUrl, fetchImpl, env });
  if (!hostBridge) return false;
  try {
    const data = await hostBridge.getIssue(FEEDBACK_REPO.owner, FEEDBACK_REPO.repo, issueNumber);
    return Boolean(data && data.state === 'open');
  } catch {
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
async function escalate({ decision, event, rowId, token, fetchImpl, bridge, baseUrl, env }) {
  if (!decision || decision.kind === 'none') {
    return { status: 'skipped', checked: true, escalated: false, reason: (decision && decision.reason) || 'nothing to escalate' };
  }
  const hostBridge = resolveBridge({ bridge, token, baseUrl, fetchImpl, env });
  if (!hostBridge) return notCheckedOutcome(NOT_CONFIGURED_REASON);
  const body = composeIssueBody(event, rowId);
  try {
    if (decision.kind === 'comment') {
      const data = await hostBridge.addIssueComment(FEEDBACK_REPO.owner, FEEDBACK_REPO.repo, decision.issueNumber, `Reported again.\n\n${body}`);
      return { status: 'escalated', checked: true, escalated: true, kind: 'comment', issueNumber: decision.issueNumber, ref: (data && (data.html_url || data.url)) || null };
    }
    const data = await hostBridge.createIssue(FEEDBACK_REPO.owner, FEEDBACK_REPO.repo, { title: decision.title, body, labels: [decision.label] });
    return { status: 'escalated', checked: true, escalated: true, kind: 'issue', issueNumber: Number(data && data.number), ref: (data && (data.html_url || data.url)) || null };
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
