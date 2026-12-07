'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const ledger = require('./helpers/schema-ledger');
const { supportSql } = require('./helpers/support-sql');
const { scriptedFetch } = require('./helpers/support-deps');
const { RateLimiter, PRESETS } = require('../lib/rate-limit');
const {
  resolveSupportAgentPolicy,
  evaluateSupportQuota,
  formatPrivacyNotice,
  AGENT_ENABLED_ENV,
  RETENTION_DAYS_ENV,
  DAILY_AI_CAP_USD_ENV,
  DAILY_AI_BUDGET_FALLBACK_ENV,
  MAX_TICKETS_PER_DAY_ENV,
  MAX_TURNS_PER_TICKET_ENV,
  MIN_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  PRIVACY_NOTICE_VERSION,
  QUOTA_REASONS,
} = require('../website/app/lib/support/policy');
const { OPTIONAL, OPTIONAL_WHY } = require('../website/app/lib/env-catalogue');
const { handleChat, handleSupportMessage } = require('../website/app/lib/support/chat-handler');
const { supportReport } = require('../website/app/lib/support/admin-report');

const NOW = new Date('2026-12-07T04:00:00Z');
const SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret
const makeLimiter = () => new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() });

beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

describe('GT-F.14: resolveSupportAgentPolicy stateless OFF default and config validation', () => {
  it('defaults strictly OFF (stateless) when unset, "0", or non-exact strings; exact "1" enables', () => {
    for (const value of [undefined, '', '0', 'true', 'yes', ' 1 ', '1\n', '01']) {
      const p = resolveSupportAgentPolicy(value === undefined ? {} : { [AGENT_ENABLED_ENV]: value });
      assert.equal(p.enabled, false, `value=${JSON.stringify(value)}`);
      assert.equal(p.stateless, true);
      assert.equal(p.valid, true);
      assert.match(p.privacyNoticeText, /stateless mode/i);
      assert.deepEqual(
        evaluateSupportQuota({ policy: p, dailyAiSpentUsd: 0, userTicketsToday: 0, ticketTurns: 0, ledgerAvailable: true }),
        { allowed: false, reason: 'disabled', stateless: true },
      );
    }

    const enabled = resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1' });
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.stateless, false);
    assert.equal(enabled.valid, true);
    assert.equal(enabled.retentionDays, 30);
    assert.equal(enabled.dailyAiBudgetUsd, 5);
    assert.equal(enabled.maxTicketsPerUserPerDay, 10);
    assert.equal(enabled.maxTurnsPerTicket, 20);
    assert.equal(enabled.privacyNoticeVersion, PRIVACY_NOTICE_VERSION);
    assert.match(enabled.privacyNoticeText, /30 days/);
  });

  it('applies valid custom env overrides and dynamically updates privacy notice retention window', () => {
    const p = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [RETENTION_DAYS_ENV]: '14',
      [DAILY_AI_CAP_USD_ENV]: '12.5',
      [MAX_TICKETS_PER_DAY_ENV]: '4',
      [MAX_TURNS_PER_TICKET_ENV]: '8',
    });
    assert.equal(p.valid, true);
    assert.equal(p.retentionDays, 14);
    assert.equal(p.dailyAiBudgetUsd, 12.5);
    assert.equal(p.maxTicketsPerUserPerDay, 4);
    assert.equal(p.maxTurnsPerTicket, 8);
    assert.match(p.privacyNoticeText, /14 days/);

    assert.match(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [RETENTION_DAYS_ENV]: '1' }).privacyNoticeText, /1 day after/);
    assert.match(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [RETENTION_DAYS_ENV]: String(MAX_RETENTION_DAYS) }).privacyNoticeText, /365 days after/);
    assert.equal(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [DAILY_AI_CAP_USD_ENV]: ' 1.2345678 ' }).dailyAiBudgetUsd, 1.234568);
    assert.equal(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [RETENTION_DAYS_ENV]: '   ' }).retentionDays, 30);
    assert.equal(resolveSupportAgentPolicy(null).stateless, true);
    assert.equal(resolveSupportAgentPolicy('not-an-env').valid, true);
    assert.equal(Object.isFrozen(p), true);
    assert.equal(Object.isFrozen(p.errors), true);
    assert.equal(Object.isFrozen(QUOTA_REASONS), true);
    assert.equal(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [DAILY_AI_BUDGET_FALLBACK_ENV]: '7.25' }).dailyAiBudgetUsd, 7.25);
    assert.equal(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [DAILY_AI_CAP_USD_ENV]: '3.5', [DAILY_AI_BUDGET_FALLBACK_ENV]: '9.0' }).dailyAiBudgetUsd, 3.5);
  });

  it('fails closed (misconfigured) on invalid, zero, negative, NaN, sub-microdollar, or out-of-range env values', () => {
    const invalidCases = [
      { [RETENTION_DAYS_ENV]: '0' }, { [RETENTION_DAYS_ENV]: '-5' }, { [RETENTION_DAYS_ENV]: 'NaN' },
      { [RETENTION_DAYS_ENV]: '3.5' }, { [RETENTION_DAYS_ENV]: String(MAX_RETENTION_DAYS + 1) },
      { [DAILY_AI_CAP_USD_ENV]: '0' }, { [DAILY_AI_CAP_USD_ENV]: '-5' }, { [DAILY_AI_CAP_USD_ENV]: 'NaN' },
      { [DAILY_AI_CAP_USD_ENV]: 'Infinity' }, { [DAILY_AI_CAP_USD_ENV]: '0.0000001' },
      { [DAILY_AI_CAP_USD_ENV]: '-2', [DAILY_AI_BUDGET_FALLBACK_ENV]: '12.5' },
      { [DAILY_AI_BUDGET_FALLBACK_ENV]: '0' },
      { [MAX_TICKETS_PER_DAY_ENV]: '0' }, { [MAX_TICKETS_PER_DAY_ENV]: '-5' }, { [MAX_TICKETS_PER_DAY_ENV]: 'NaN' },
      { [MAX_TURNS_PER_TICKET_ENV]: '0' }, { [MAX_TURNS_PER_TICKET_ENV]: '-5' }, { [MAX_TURNS_PER_TICKET_ENV]: 'NaN' },
    ];
    for (const override of invalidCases) {
      const p = resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', ...override });
      assert.equal(p.valid, false, JSON.stringify(override));
      assert.ok(p.errors.length >= 1);
      assert.match(p.privacyNoticeText, /paused until the operator corrects it/i);
      const q = evaluateSupportQuota({ policy: p, dailyAiSpentUsd: 0, userTicketsToday: 0, ticketTurns: 0, ledgerAvailable: true });
      assert.equal(q.allowed, false);
      assert.equal(q.reason, 'misconfigured');
    }
    assert.match(formatPrivacyNotice({ enabled: true, valid: true, retentionDays: 7.5 }), /paused until the operator corrects it/i);
    assert.match(formatPrivacyNotice({ enabled: false, valid: false, retentionDays: null }), /stateless mode/i);
    assert.equal(MIN_RETENTION_DAYS, 1);
  });
});

describe('GT-F.14: evaluateSupportQuota cap control pairs and Three-State Honesty', () => {
  const activePolicy = resolveSupportAgentPolicy({
    [AGENT_ENABLED_ENV]: '1',
    [DAILY_AI_CAP_USD_ENV]: '5',
    [MAX_TICKETS_PER_DAY_ENV]: '10',
    [MAX_TURNS_PER_TICKET_ENV]: '20',
  });

  it('control pair — daily AI cap: below cap allowed, at/above cap blocked with daily-ai-cap', () => {
    const ok = evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 4.99, userTicketsToday: 0, ticketTurns: 0, ledgerAvailable: true });
    assert.equal(ok.allowed, true);
    assert.equal(ok.reason, 'ok');
    assert.equal(ok.remaining.dailyAiBudgetUsd, 0.01);
    for (const spent of [5, 5.01, 25]) {
      const blocked = evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: spent, userTicketsToday: 0, ticketTurns: 0, ledgerAvailable: true });
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.reason, 'daily-ai-cap');
      assert.equal(blocked.remaining.dailyAiBudgetUsd, 0);
    }
  });

  it('control pair — daily ticket cap: below cap allowed, at/above cap blocked with daily-ticket-cap', () => {
    const ok = evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 1, userTicketsToday: 9, ticketTurns: 0, ledgerAvailable: true });
    assert.equal(ok.allowed, true);
    assert.equal(ok.remaining.userTicketsToday, 1);
    for (const tickets of [10, 11]) {
      const blocked = evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 1, userTicketsToday: tickets, ticketTurns: 0, ledgerAvailable: true });
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.reason, 'daily-ticket-cap');
      assert.equal(blocked.remaining.userTicketsToday, 0);
    }
  });

  it('control pair — per-ticket turn cap: below cap allowed, at/above cap blocked with ticket-turn-cap', () => {
    const ok = evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 1, userTicketsToday: 2, ticketTurns: 19, ledgerAvailable: true });
    assert.equal(ok.allowed, true);
    assert.equal(ok.remaining.ticketTurns, 1);
    for (const turns of [20, 25]) {
      const blocked = evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 1, userTicketsToday: 2, ticketTurns: turns, ledgerAvailable: true });
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.reason, 'ticket-turn-cap');
      assert.equal(blocked.remaining.ticketTurns, 0);
    }
  });

  it('unreadable ledger or corrupt counters fail closed with notChecked: true', () => {
    assert.deepEqual(
      evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 0, userTicketsToday: 0, ticketTurns: 0, ledgerAvailable: false }),
      { allowed: false, reason: 'ledger-unavailable', notChecked: true },
    );
    for (const badInput of [{ dailyAiSpentUsd: Number.NaN }, { dailyAiSpentUsd: -1 }, { userTicketsToday: -1 }, { ticketTurns: 1.5 }]) {
      assert.deepEqual(evaluateSupportQuota({ policy: activePolicy, ...badInput, ledgerAvailable: true }), { allowed: false, reason: 'ledger-unavailable', notChecked: true });
    }
    assert.deepEqual(evaluateSupportQuota(), { allowed: false, reason: 'misconfigured' });
    assert.deepEqual(evaluateSupportQuota({ policy: { enabled: true, valid: true, dailyAiBudgetUsd: 0, maxTicketsPerUserPerDay: 10, maxTurnsPerTicket: 20 } }), { allowed: false, reason: 'misconfigured', errors: [] });
  });

  it('avoids floating-point drift via micro-dollar math and enforces deterministic cap precedence', () => {
    const frac = resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [DAILY_AI_CAP_USD_ENV]: '0.3' });
    assert.equal(evaluateSupportQuota({ policy: frac, dailyAiSpentUsd: 0.1 }).remaining.dailyAiBudgetUsd, 0.2);
    assert.equal(evaluateSupportQuota({ policy: frac, dailyAiSpentUsd: 0.1 + 0.2 }).reason, 'daily-ai-cap');
    assert.equal(evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 7.5, userTicketsToday: 15, ticketTurns: 25 }).reason, 'daily-ai-cap');
    assert.equal(evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 2, userTicketsToday: 10, ticketTurns: 20 }).reason, 'daily-ticket-cap');
  });
});

describe('GT-F.14: non-auth handler and admin-report wiring', () => {
  it('handleChat fails closed to stateless mode (zero DB calls) when policy env is misconfigured', async () => {
    const sql = supportSql();
    let gotSql = 0;
    const res = await handleChat({
      body: { message: 'How much is Full Scan?' },
      session: null,
      clientIp: () => '198.51.100.10',
      env: { SESSION_SECRET: SECRET, [AGENT_ENABLED_ENV]: '1', [DAILY_AI_CAP_USD_ENV]: '-5' },
      getSql: () => { gotSql += 1; return sql; },
      deliver: async () => ({ ok: true }),
      statelessLimiter: makeLimiter(),
      fetch: scriptedFetch([]),
      now: NOW,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.mode, 'stateless');
    assert.equal(gotSql, 0);
    assert.equal(sql.log.length, 0);
  });

  it('handleSupportMessage enforces per-ticket turn cap (below cap 200, at cap 429 ticket-turn-cap)', async () => {
    const sql = supportSql();
    const env = { SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [MAX_TURNS_PER_TICKET_ENV]: '2' };
    const call = (conversationId) => handleSupportMessage({
      body: { message: 'How much is a Quick Scan?', ...(conversationId ? { conversationId } : {}) },
      session: null,
      clientIp: () => '198.51.100.22',
      env,
      sql,
      deliver: async () => ({ ok: true }),
      fetch: scriptedFetch([]),
      now: NOW,
    });
    const t1 = await call(null);
    assert.equal(t1.status, 200);
    const t2 = await call(t1.body.conversationId);
    assert.equal(t2.status, 200);
    const t3 = await call(t1.body.conversationId);
    assert.equal(t3.status, 429);
    assert.equal(t3.body.reason, 'ticket-turn-cap');
  });

  it('supportReport exposes resolved policy metadata in config section', async () => {
    const report = await supportReport({
      sql: supportSql(),
      env: { [AGENT_ENABLED_ENV]: '0', [RETENTION_DAYS_ENV]: '45' },
      now: NOW,
    });
    assert.equal(report.config.state, 'ok');
    assert.equal(report.config.policy.enabled, false);
    assert.equal(report.config.policy.stateless, true);
    assert.equal(report.config.policy.retentionDays, 45);
    assert.equal(report.config.policy.privacyNoticeVersion, PRIVACY_NOTICE_VERSION);
  });

  it('handleSupportMessage returns 503 with zero DB calls when policy is misconfigured, and env-catalogue registers GT-F.14 vars', async () => {
    const sql = supportSql();
    const res = await handleSupportMessage({
      body: { message: 'Hello' },
      session: null,
      clientIp: () => '198.51.100.33',
      env: { SESSION_SECRET: SECRET, [DAILY_AI_CAP_USD_ENV]: '-5' },
      sql,
      deliver: async () => ({ ok: true }),
      fetch: scriptedFetch([]),
      now: NOW,
    });
    assert.equal(res.status, 503);
    assert.equal(sql.log.length, 0);

    for (const name of [AGENT_ENABLED_ENV, RETENTION_DAYS_ENV, DAILY_AI_CAP_USD_ENV, DAILY_AI_BUDGET_FALLBACK_ENV, MAX_TICKETS_PER_DAY_ENV, MAX_TURNS_PER_TICKET_ENV]) {
      assert.ok(OPTIONAL.includes(name), `${name} registered in env-catalogue OPTIONAL`);
      assert.ok(typeof OPTIONAL_WHY[name] === 'string' && OPTIONAL_WHY[name].trim().length > 0, `${name} has OPTIONAL_WHY`);
    }
  });
});
