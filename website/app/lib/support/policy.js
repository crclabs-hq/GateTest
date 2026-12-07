'use strict';
/**
 * Support agent policy, retention window, daily AI cap, ticket caps, and
 * per-ticket turn cap (GT-F.14) — unified over store.js and budget.js so
 * every caller reads the same single-source-of-truth parsers.
 *
 * Privacy gate: GATETEST_SUPPORT_AGENT_ENABLED stays strictly OFF unless exact
 * '1' (stateless OFF guarantee). Invalid configured values fail closed as
 * `misconfigured`; unreadable usage ledgers fail closed as `ledger-unavailable`
 * with `notChecked: true` (Three-State Honesty).
 */

const { supportRetentionDays, RETENTION_ENV: RETENTION_DAYS_ENV, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS } = require('./store');
const {
  SUPPORT_DAILY_AI_BUDGET_ENV: DAILY_AI_BUDGET_ENV, MAX_TICKETS_PER_DAY_ENV, MAX_TICKETS_PER_IP_ENV,
  DEFAULT_MAX_TICKETS_PER_DAY, DEFAULT_MAX_TICKETS_PER_IP_PER_DAY, supportDailyCap, supportTicketCaps, positiveIntEnv,
} = require('./budget');

// off-by-default: 2026-12-07 same privacy gate as chat-handler.js supportAgentEnabled (class d); docs/ops/FEATURE-SWITCHES.md
const AGENT_ENABLED_ENV = 'GATETEST_SUPPORT_AGENT_ENABLED';
const MAX_TURNS_PER_TICKET_ENV = 'GATETEST_SUPPORT_MAX_TURNS_PER_TICKET';
const DEFAULT_MAX_TURNS_PER_TICKET = 20;
const PRIVACY_NOTICE_VERSION = '2026-12-07.v1';

const QUOTA_REASONS = Object.freeze({
  ok: 'ok', disabled: 'disabled', misconfigured: 'misconfigured', ledgerUnavailable: 'ledger-unavailable',
  dailyAiCap: 'daily-ai-cap', dailyTicketCap: 'daily-ticket-cap', ticketTurnCap: 'ticket-turn-cap',
});

const isNonNegativeNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isNonNegativeInt = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const toMicros = (v) => {
  if (!isNonNegativeNumber(v)) return null;
  const m = Math.round(v * 1e6);
  return Number.isSafeInteger(m) ? m : null;
};

/** Plain-English runtime privacy disclosure text tied dynamically to retentionDays. */
function formatPrivacyNotice({ enabled, valid, retentionDays }) {
  if (!enabled) {
    return 'Support chat is currently in stateless mode: answers come only from published product information and nothing you type is stored.';
  }
  const invalidMsg = 'Support chat policy configuration is invalid; storage and automated AI responses are paused until the operator corrects it.';
  if (!valid) return invalidMsg;
  if (retentionDays === null) {
    return 'Support chat stores your conversation to continue the thread and hand off unresolved issues to a person. Credentials and payment card numbers are redacted before storage. No automatic conversation retention deletion window is configured yet.';
  }
  if (!isNonNegativeInt(retentionDays) || retentionDays < MIN_RETENTION_DAYS || retentionDays > MAX_RETENTION_DAYS) return invalidMsg;
  const unit = retentionDays === 1 ? 'day' : 'days';
  return `Support chat stores your conversation to continue the thread and hand off unresolved issues to a person. Credentials and payment card numbers are redacted before storage, and conversations are retained for up to ${retentionDays} ${unit} after the last message.`;
}

/** Resolve and validate the support agent runtime policy from `env`. */
function resolveSupportAgentPolicy(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  // off-by-default: 2026-12-07 privacy text, retention window and caps stay gated behind exact '1' (class d); docs/ops/FEATURE-SWITCHES.md
  const enabled = source[AGENT_ENABLED_ENV] === '1';

  const retention = supportRetentionDays(source);
  const dailyCap = supportDailyCap(source);
  const ticketCaps = supportTicketCaps(source);
  const maxTurns = positiveIntEnv(source, MAX_TURNS_PER_TICKET_ENV, DEFAULT_MAX_TURNS_PER_TICKET);

  const errors = [];
  if (retention.configured && !retention.valid) errors.push(`${RETENTION_DAYS_ENV} must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}`);
  if (dailyCap.configured && !dailyCap.valid) errors.push(`${DAILY_AI_BUDGET_ENV} must be a positive finite USD amount`);
  if (ticketCaps.global < 1) errors.push(`${MAX_TICKETS_PER_DAY_ENV} must be a positive integer`);
  if (ticketCaps.perIp < 1) errors.push(`${MAX_TICKETS_PER_IP_ENV} must be a positive integer`);
  if (!maxTurns.ok) errors.push(`${MAX_TURNS_PER_TICKET_ENV} must be a positive integer`);

  const valid = errors.length === 0;
  const retentionDays = retention.valid ? retention.days : null;
  const dailyAiBudgetUsd = dailyCap.valid ? dailyCap.micros / 1e6 : null;

  return Object.freeze({
    enabled,
    stateless: !enabled,
    valid,
    errors: Object.freeze(errors),
    retentionConfigured: retention.configured,
    retentionDays,
    dailyAiBudgetConfigured: dailyCap.configured,
    dailyAiBudgetUsd,
    maxTicketsPerDay: ticketCaps.global > 0 ? ticketCaps.global : null,
    maxTicketsPerIpPerDay: ticketCaps.perIp > 0 ? ticketCaps.perIp : null,
    maxTurnsPerTicket: maxTurns.ok ? maxTurns.value : null,
    privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
    privacyNoticeText: formatPrivacyNotice({ enabled, valid, retentionDays }),
  });
}

/** Pure fail-closed enforcement of the per-ticket user-turn cap. */
function evaluateTicketTurnQuota(ticketTurns, policy) {
  if (!policy || typeof policy !== 'object') return { allowed: false, reason: QUOTA_REASONS.misconfigured };
  if (policy.valid !== true || !isNonNegativeInt(policy.maxTurnsPerTicket) || policy.maxTurnsPerTicket < 1) {
    return { allowed: false, reason: QUOTA_REASONS.misconfigured, errors: Array.isArray(policy.errors) ? [...policy.errors] : [] };
  }
  if (!isNonNegativeInt(ticketTurns)) return { allowed: false, reason: QUOTA_REASONS.ledgerUnavailable, notChecked: true };
  const remaining = { ticketTurns: Math.max(0, policy.maxTurnsPerTicket - ticketTurns) };
  if (ticketTurns >= policy.maxTurnsPerTicket) return { allowed: false, reason: QUOTA_REASONS.ticketTurnCap, remaining };
  return { allowed: true, reason: QUOTA_REASONS.ok, remaining };
}

/** Pure fail-closed enforcement of support agent policy and usage caps. */
function evaluateSupportQuota({
  policy, dailyAiSpentUsd = 0, ticketsToday = 0, ipTicketsToday = 0, ticketTurns = 0, ledgerAvailable = true,
} = {}) {
  if (!policy || typeof policy !== 'object') return { allowed: false, reason: QUOTA_REASONS.misconfigured };
  if (policy.enabled !== true) return { allowed: false, reason: QUOTA_REASONS.disabled, stateless: true };
  const capMicros = policy.dailyAiBudgetUsd === null ? null : toMicros(policy.dailyAiBudgetUsd);
  if (
    policy.valid !== true
    || (policy.dailyAiBudgetUsd !== null && (capMicros === null || capMicros <= 0))
    || !isNonNegativeInt(policy.maxTicketsPerDay) || policy.maxTicketsPerDay < 1
    || !isNonNegativeInt(policy.maxTicketsPerIpPerDay) || policy.maxTicketsPerIpPerDay < 1
    || !isNonNegativeInt(policy.maxTurnsPerTicket) || policy.maxTurnsPerTicket < 1
  ) {
    return { allowed: false, reason: QUOTA_REASONS.misconfigured, errors: Array.isArray(policy.errors) ? [...policy.errors] : [] };
  }
  const spentMicros = toMicros(dailyAiSpentUsd);
  if (ledgerAvailable !== true || spentMicros === null || !isNonNegativeInt(ticketsToday) || !isNonNegativeInt(ipTicketsToday) || !isNonNegativeInt(ticketTurns)) {
    return { allowed: false, reason: QUOTA_REASONS.ledgerUnavailable, notChecked: true };
  }
  const remaining = {
    dailyAiBudgetUsd: capMicros === null ? null : Math.max(0, capMicros - spentMicros) / 1e6,
    ticketsToday: Math.max(0, policy.maxTicketsPerDay - ticketsToday),
    ipTicketsToday: Math.max(0, policy.maxTicketsPerIpPerDay - ipTicketsToday),
    ticketTurns: Math.max(0, policy.maxTurnsPerTicket - ticketTurns),
  };
  if (capMicros !== null && spentMicros >= capMicros) return { allowed: false, reason: QUOTA_REASONS.dailyAiCap, remaining };
  if (ticketsToday >= policy.maxTicketsPerDay || ipTicketsToday >= policy.maxTicketsPerIpPerDay) {
    return { allowed: false, reason: QUOTA_REASONS.dailyTicketCap, remaining };
  }
  const turn = evaluateTicketTurnQuota(ticketTurns, policy);
  if (!turn.allowed) return { allowed: false, reason: turn.reason, remaining };
  return { allowed: true, reason: QUOTA_REASONS.ok, remaining };
}

module.exports = {
  AGENT_ENABLED_ENV, RETENTION_DAYS_ENV, DAILY_AI_BUDGET_ENV, MAX_TICKETS_PER_DAY_ENV, MAX_TICKETS_PER_IP_ENV,
  MAX_TURNS_PER_TICKET_ENV, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, DEFAULT_MAX_TICKETS_PER_DAY,
  DEFAULT_MAX_TICKETS_PER_IP_PER_DAY, DEFAULT_MAX_TURNS_PER_TICKET, PRIVACY_NOTICE_VERSION, QUOTA_REASONS,
  formatPrivacyNotice, resolveSupportAgentPolicy, evaluateTicketTurnQuota, evaluateSupportQuota,
};
