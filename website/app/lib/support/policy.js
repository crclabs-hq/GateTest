'use strict';
/**
 * Support agent policy, retention window, daily AI cap, and per-ticket caps
 * (GT-F.14) — single source of truth for policy resolution and fail-closed
 * quota enforcement.
 *
 * Privacy gate: GATETEST_SUPPORT_AGENT_ENABLED stays strictly OFF unless exact
 * '1' (stateless OFF guarantee). Invalid configured values fail closed as
 * `misconfigured`; unreadable usage ledgers fail closed as `ledger-unavailable`
 * with `notChecked: true` (Three-State Honesty).
 */

// off-by-default: 2026-12-07 same privacy gate as chat-handler.js supportAgentEnabled (class d); docs/ops/FEATURE-SWITCHES.md
const AGENT_ENABLED_ENV = 'GATETEST_SUPPORT_AGENT_ENABLED';
const RETENTION_DAYS_ENV = 'GATETEST_SUPPORT_RETENTION_DAYS';
const DAILY_AI_CAP_USD_ENV = 'GATETEST_SUPPORT_DAILY_AI_CAP_USD';
const DAILY_AI_BUDGET_FALLBACK_ENV = 'GATETEST_SUPPORT_DAILY_AI_BUDGET_USD';
const MAX_TICKETS_PER_DAY_ENV = 'GATETEST_SUPPORT_MAX_TICKETS_PER_DAY';
const MAX_TURNS_PER_TICKET_ENV = 'GATETEST_SUPPORT_MAX_TURNS_PER_TICKET';

const DEFAULT_RETENTION_DAYS = 30;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 365;
const DEFAULT_DAILY_AI_BUDGET_USD = 5;
const DEFAULT_MAX_TICKETS_PER_USER_PER_DAY = 10;
const DEFAULT_MAX_TURNS_PER_TICKET = 20;
const PRIVACY_NOTICE_VERSION = '2026-12-07.v1';

const QUOTA_REASONS = Object.freeze({
  ok: 'ok',
  disabled: 'disabled',
  misconfigured: 'misconfigured',
  ledgerUnavailable: 'ledger-unavailable',
  dailyAiCap: 'daily-ai-cap',
  dailyTicketCap: 'daily-ticket-cap',
  ticketTurnCap: 'ticket-turn-cap',
});

const readRawEnv = (env, name) => (env && typeof env === 'object' && typeof env[name] === 'string' ? env[name].trim() : '');
const isNonNegativeNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isNonNegativeInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function parsePositiveInt(env, name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = readRawEnv(env, name);
  if (!raw) return { ok: true, value: fallback, source: 'default' };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    return { ok: false, value: null, error: `${name} must be an integer between ${min} and ${max}` };
  }
  return { ok: true, value: n, source: 'env' };
}

function parseDailyAiCapUsd(env) {
  const primaryRaw = readRawEnv(env, DAILY_AI_CAP_USD_ENV);
  const envName = primaryRaw ? DAILY_AI_CAP_USD_ENV : DAILY_AI_BUDGET_FALLBACK_ENV;
  const raw = primaryRaw || readRawEnv(env, DAILY_AI_BUDGET_FALLBACK_ENV);
  if (!raw) return { ok: true, value: DEFAULT_DAILY_AI_BUDGET_USD, source: 'default' };
  const n = Number(raw);
  const rounded = Math.round(n * 1e6) / 1e6;
  if (!Number.isFinite(n) || n <= 0 || rounded <= 0) {
    return { ok: false, value: null, error: `${envName} must be a positive finite USD amount` };
  }
  return { ok: true, value: rounded, source: 'env' };
}

/** Plain-English runtime privacy disclosure text tied dynamically to retentionDays. */
function formatPrivacyNotice({ enabled, valid, retentionDays }) {
  if (!enabled) {
    return 'Support chat is currently in stateless mode: answers come only from published product information and nothing you type is stored.';
  }
  if (!valid || !Number.isInteger(retentionDays)) {
    return 'Support chat policy configuration is invalid; storage and automated AI responses are paused until the operator corrects it.';
  }
  const unit = retentionDays === 1 ? 'day' : 'days';
  return `Support chat stores your conversation to continue the thread and hand off unresolved issues to a person. Credentials and payment card numbers are redacted before storage, and conversations are retained for up to ${retentionDays} ${unit} after the last message.`;
}

/** Resolve and validate the support agent runtime policy from `env`. */
function resolveSupportAgentPolicy(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  // off-by-default: 2026-12-07 privacy text, retention window and caps stay gated behind exact '1' (class d); docs/ops/FEATURE-SWITCHES.md
  const enabled = source[AGENT_ENABLED_ENV] === '1';

  const retention = parsePositiveInt(source, RETENTION_DAYS_ENV, DEFAULT_RETENTION_DAYS, { min: MIN_RETENTION_DAYS, max: MAX_RETENTION_DAYS });
  const dailyCap = parseDailyAiCapUsd(source);
  const maxTickets = parsePositiveInt(source, MAX_TICKETS_PER_DAY_ENV, DEFAULT_MAX_TICKETS_PER_USER_PER_DAY);
  const maxTurns = parsePositiveInt(source, MAX_TURNS_PER_TICKET_ENV, DEFAULT_MAX_TURNS_PER_TICKET);

  const errors = [retention, dailyCap, maxTickets, maxTurns].filter((e) => !e.ok).map((e) => e.error);
  const valid = errors.length === 0;

  return Object.freeze({
    enabled,
    stateless: !enabled,
    valid,
    errors: Object.freeze(errors),
    retentionDays: retention.value,
    dailyAiBudgetUsd: dailyCap.value,
    maxTicketsPerUserPerDay: maxTickets.value,
    maxTurnsPerTicket: maxTurns.value,
    privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
    privacyNoticeText: formatPrivacyNotice({ enabled, valid, retentionDays: retention.value }),
  });
}

/** Pure fail-closed enforcement of support agent policy and usage caps. */
function evaluateSupportQuota({
  policy,
  dailyAiSpentUsd = 0,
  userTicketsToday = 0,
  ticketTurns = 0,
  ledgerAvailable = true,
} = {}) {
  if (!policy || typeof policy !== 'object') return { allowed: false, reason: QUOTA_REASONS.misconfigured };
  if (policy.enabled !== true) return { allowed: false, reason: QUOTA_REASONS.disabled, stateless: true };
  if (
    policy.valid !== true
    || !isNonNegativeNumber(policy.dailyAiBudgetUsd) || policy.dailyAiBudgetUsd <= 0
    || !isNonNegativeInt(policy.maxTicketsPerUserPerDay) || policy.maxTicketsPerUserPerDay < 1
    || !isNonNegativeInt(policy.maxTurnsPerTicket) || policy.maxTurnsPerTicket < 1
  ) {
    return { allowed: false, reason: QUOTA_REASONS.misconfigured, errors: Array.isArray(policy.errors) ? [...policy.errors] : [] };
  }
  if (ledgerAvailable !== true) return { allowed: false, reason: QUOTA_REASONS.ledgerUnavailable, notChecked: true };
  if (!isNonNegativeNumber(dailyAiSpentUsd) || !isNonNegativeInt(userTicketsToday) || !isNonNegativeInt(ticketTurns)) {
    return { allowed: false, reason: QUOTA_REASONS.ledgerUnavailable, notChecked: true };
  }

  const capMicros = Math.round(policy.dailyAiBudgetUsd * 1e6);
  const spentMicros = Math.round(dailyAiSpentUsd * 1e6);
  const remaining = {
    dailyAiBudgetUsd: Math.max(0, capMicros - spentMicros) / 1e6,
    userTicketsToday: Math.max(0, policy.maxTicketsPerUserPerDay - userTicketsToday),
    ticketTurns: Math.max(0, policy.maxTurnsPerTicket - ticketTurns),
  };

  if (spentMicros >= capMicros) return { allowed: false, reason: QUOTA_REASONS.dailyAiCap, remaining };
  if (userTicketsToday >= policy.maxTicketsPerUserPerDay) return { allowed: false, reason: QUOTA_REASONS.dailyTicketCap, remaining };
  if (ticketTurns >= policy.maxTurnsPerTicket) return { allowed: false, reason: QUOTA_REASONS.ticketTurnCap, remaining };
  return { allowed: true, reason: QUOTA_REASONS.ok, remaining };
}

module.exports = {
  AGENT_ENABLED_ENV,
  RETENTION_DAYS_ENV,
  DAILY_AI_CAP_USD_ENV,
  DAILY_AI_BUDGET_FALLBACK_ENV,
  MAX_TICKETS_PER_DAY_ENV,
  MAX_TURNS_PER_TICKET_ENV,
  DEFAULT_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  DEFAULT_DAILY_AI_BUDGET_USD,
  DEFAULT_MAX_TICKETS_PER_USER_PER_DAY,
  DEFAULT_MAX_TURNS_PER_TICKET,
  PRIVACY_NOTICE_VERSION,
  QUOTA_REASONS,
  formatPrivacyNotice,
  resolveSupportAgentPolicy,
  evaluateSupportQuota,
};
