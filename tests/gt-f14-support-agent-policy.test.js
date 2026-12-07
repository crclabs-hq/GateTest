'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const ledger = require('./helpers/schema-ledger');
const { supportSql } = require('./helpers/support-sql');
const { scriptedFetch } = require('./helpers/support-deps');
const { RateLimiter, PRESETS } = require('../lib/rate-limit');
const store = require('../website/app/lib/support/store');
const budget = require('../website/app/lib/support/budget');
const {
  resolveSupportAgentPolicy,
  evaluateTicketTurnQuota,
  evaluateSupportQuota,
  formatPrivacyNotice,
  AGENT_ENABLED_ENV,
  RETENTION_DAYS_ENV,
  DAILY_AI_BUDGET_ENV,
  MAX_TICKETS_PER_DAY_ENV,
  MAX_TICKETS_PER_IP_ENV,
  MAX_TURNS_PER_TICKET_ENV,
  MIN_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  PRIVACY_NOTICE_VERSION,
  QUOTA_REASONS,
} = require('../website/app/lib/support/policy');
const { OPTIONAL, OPTIONAL_WHY } = require('../website/app/lib/env-catalogue');
const { handleChat, handleSupportMessage, supportAgentEnabled } = require('../website/app/lib/support/chat-handler');
const { supportReport } = require('../website/app/lib/support/admin-report');

const NOW = new Date('2026-12-07T04:00:00Z');
const SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret
const makeLimiter = () => new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() });

beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

describe('GT-F.14: unified policy resolution, stateless OFF default, and overflow guards', () => {
  it('defaults strictly OFF (stateless) unless exact "1", and agrees with store.js and budget.js defaults', () => {
    for (const value of [undefined, '', '0', 'true', 'yes', ' 1 ', '1\n', '01']) {
      const env = value === undefined ? {} : { [AGENT_ENABLED_ENV]: value };
      const p = resolveSupportAgentPolicy(env);
      assert.equal(p.enabled, false, `value=${JSON.stringify(value)}`);
      assert.equal(p.stateless, true);
      assert.equal(p.valid, true);
      assert.equal(supportAgentEnabled(env), false);
      assert.match(p.privacyNoticeText, /stateless mode/i);
      assert.deepEqual(evaluateSupportQuota({ policy: p }), { allowed: false, reason: 'disabled', stateless: true });
    }

    const onEnv = { [AGENT_ENABLED_ENV]: '1' };
    const enabled = resolveSupportAgentPolicy(onEnv);
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.stateless, false);
    assert.equal(enabled.valid, true);
    assert.equal(supportAgentEnabled(onEnv), true);
    assert.equal(enabled.retentionDays, store.supportRetentionDays(onEnv).days);
    assert.equal(enabled.retentionDays, null);
    assert.equal(enabled.dailyAiBudgetUsd, null);
    assert.equal(budget.supportDailyCap(onEnv).configured, false);
    assert.equal(enabled.maxTicketsPerDay, budget.supportTicketCaps(onEnv).global);
    assert.equal(enabled.maxTicketsPerIpPerDay, budget.supportTicketCaps(onEnv).perIp);
    assert.equal(enabled.maxTurnsPerTicket, 20);
    assert.equal(enabled.privacyNoticeVersion, PRIVACY_NOTICE_VERSION);
    assert.match(enabled.privacyNoticeText, /No automatic conversation retention deletion window is configured/i);
  });

  it('applies custom env overrides in exact lockstep with store.js and budget.js', () => {
    const customEnv = {
      [AGENT_ENABLED_ENV]: '1',
      [RETENTION_DAYS_ENV]: '14',
      [DAILY_AI_BUDGET_ENV]: '12.5',
      [MAX_TICKETS_PER_DAY_ENV]: '40',
      [MAX_TICKETS_PER_IP_ENV]: '5',
      [MAX_TURNS_PER_TICKET_ENV]: '8',
    };
    const p = resolveSupportAgentPolicy(customEnv);
    assert.equal(p.valid, true);
    assert.equal(p.retentionDays, store.supportRetentionDays(customEnv).days);
    assert.equal(p.retentionDays, 14);
    assert.equal(p.dailyAiBudgetUsd, budget.supportDailyCap(customEnv).micros / 1e6);
    assert.equal(p.dailyAiBudgetUsd, 12.5);
    assert.equal(p.maxTicketsPerDay, budget.supportTicketCaps(customEnv).global);
    assert.equal(p.maxTicketsPerIpPerDay, budget.supportTicketCaps(customEnv).perIp);
    assert.equal(p.maxTurnsPerTicket, 8);
    assert.match(p.privacyNoticeText, /14 days after/);
    assert.match(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [RETENTION_DAYS_ENV]: '1' }).privacyNoticeText, /1 day after/);
    assert.equal(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [DAILY_AI_BUDGET_ENV]: ' 1.2345678 ' }).dailyAiBudgetUsd, 1.234568);
    assert.equal(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [DAILY_AI_BUDGET_ENV]: '1000000' }).valid, true);
    assert.equal(Object.isFrozen(p) && Object.isFrozen(p.errors) && Object.isFrozen(QUOTA_REASONS), true);
  });

  it('control pair — overflow ("1e308") and invalid env values fail closed across policy, budget, and supportAgentEnabled', () => {
    assert.equal(budget.supportDailyCap({ [DAILY_AI_BUDGET_ENV]: '1e308' }).valid, false);
    assert.equal(budget.supportDailyCap({ [DAILY_AI_BUDGET_ENV]: '100' }).valid, true);

    const invalidCases = [
      { [RETENTION_DAYS_ENV]: '0' }, { [RETENTION_DAYS_ENV]: '-5' }, { [RETENTION_DAYS_ENV]: 'NaN' },
      { [RETENTION_DAYS_ENV]: '3.5' }, { [RETENTION_DAYS_ENV]: String(MAX_RETENTION_DAYS + 1) },
      { [DAILY_AI_BUDGET_ENV]: '0' }, { [DAILY_AI_BUDGET_ENV]: '-5' }, { [DAILY_AI_BUDGET_ENV]: 'NaN' },
      { [DAILY_AI_BUDGET_ENV]: 'Infinity' }, { [DAILY_AI_BUDGET_ENV]: '1e308' }, { [DAILY_AI_BUDGET_ENV]: '0.0000001' },
      { [MAX_TICKETS_PER_DAY_ENV]: '0' }, { [MAX_TICKETS_PER_DAY_ENV]: '-5' }, { [MAX_TICKETS_PER_DAY_ENV]: '1e308' },
      { [MAX_TICKETS_PER_IP_ENV]: '0' }, { [MAX_TICKETS_PER_IP_ENV]: 'NaN' },
      { [MAX_TURNS_PER_TICKET_ENV]: '0' }, { [MAX_TURNS_PER_TICKET_ENV]: '-5' }, { [MAX_TURNS_PER_TICKET_ENV]: '1e308' },
    ];
    for (const override of invalidCases) {
      const env = { [AGENT_ENABLED_ENV]: '1', ...override };
      const p = resolveSupportAgentPolicy(env);
      assert.equal(p.valid, false, JSON.stringify(override));
      assert.equal(supportAgentEnabled(env), false, `supportAgentEnabled must fail closed: ${JSON.stringify(override)}`);
      assert.ok(p.errors.length >= 1);
      assert.match(p.privacyNoticeText, /paused until the operator corrects it/i);
      assert.equal(evaluateSupportQuota({ policy: p }).reason, 'misconfigured');
    }
    assert.match(formatPrivacyNotice({ enabled: true, valid: true, retentionDays: 7.5 }), /paused until the operator corrects it/i);
    assert.equal(MIN_RETENTION_DAYS, 1);
  });
});

describe('GT-F.14: pure quota evaluators and Three-State Honesty', () => {
  const activePolicy = resolveSupportAgentPolicy({
    [AGENT_ENABLED_ENV]: '1',
    [DAILY_AI_BUDGET_ENV]: '5',
    [MAX_TICKETS_PER_DAY_ENV]: '10',
    [MAX_TICKETS_PER_IP_ENV]: '3',
    [MAX_TURNS_PER_TICKET_ENV]: '20',
  });

  it('enforces daily AI cap, global/per-IP ticket caps, and turn cap with micro-dollar precision', () => {
    assert.equal(evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 4.99 }).remaining.dailyAiBudgetUsd, 0.01);
    assert.equal(evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 5 }).reason, 'daily-ai-cap');
    assert.equal(evaluateSupportQuota({ policy: activePolicy, ticketsToday: 9, ipTicketsToday: 2 }).allowed, true);
    assert.equal(evaluateSupportQuota({ policy: activePolicy, ticketsToday: 10 }).reason, 'daily-ticket-cap');
    assert.equal(evaluateSupportQuota({ policy: activePolicy, ipTicketsToday: 3 }).reason, 'daily-ticket-cap');
    assert.equal(evaluateTicketTurnQuota(19, activePolicy).allowed, true);
    assert.equal(evaluateTicketTurnQuota(20, activePolicy).reason, 'ticket-turn-cap');

    const frac = resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1', [DAILY_AI_BUDGET_ENV]: '0.3' });
    assert.equal(evaluateSupportQuota({ policy: frac, dailyAiSpentUsd: 0.1 }).remaining.dailyAiBudgetUsd, 0.2);
    assert.equal(evaluateSupportQuota({ policy: frac, dailyAiSpentUsd: 0.1 + 0.2 }).reason, 'daily-ai-cap');
  });

  it('fails closed with notChecked: true on unreadable ledger or corrupt counters', () => {
    assert.deepEqual(evaluateSupportQuota({ policy: activePolicy, ledgerAvailable: false }), { allowed: false, reason: 'ledger-unavailable', notChecked: true });
    assert.deepEqual(evaluateSupportQuota({ policy: activePolicy, dailyAiSpentUsd: 1e308 }), { allowed: false, reason: 'ledger-unavailable', notChecked: true });
    for (const bad of [null, undefined, -1, 1.5, Number.NaN, '5']) {
      assert.deepEqual(evaluateTicketTurnQuota(bad, activePolicy), { allowed: false, reason: 'ledger-unavailable', notChecked: true });
    }
    assert.deepEqual(evaluateTicketTurnQuota(0, null), { allowed: false, reason: 'misconfigured' });
  });
});

describe('GT-F.14: real COUNT(*) per-ticket turn cap, fail-closed 503, and admin-report agreement', () => {
  it('control pair — enforces turn cap > HISTORY_LIMIT/2 (cap=10) via SQL COUNT(*), not capped historyOf', async () => {
    const sql = supportSql();
    const env = { SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [MAX_TURNS_PER_TICKET_ENV]: '10' };
    let conversationId = null;
    for (let turn = 1; turn <= 10; turn += 1) {
      const res = await handleSupportMessage({
        body: { message: `How much is a Quick Scan? (${turn})`, ...(conversationId ? { conversationId } : {}) },
        session: null,
        clientIp: () => '198.51.100.22',
        env,
        sql,
        deliver: async () => ({ ok: true }),
        fetch: scriptedFetch([]),
        now: new Date(NOW.getTime() + turn * 61_000),
      });
      assert.equal(res.status, 200, `turn ${turn} within cap=10 must succeed`);
      conversationId = res.body.conversationId;
    }
    const history = await store.historyOf(sql, conversationId);
    assert.equal(history.filter((m) => m.role === 'user').length, store.HISTORY_LIMIT / 2, 'historyOf clips at HISTORY_LIMIT/2 user turns');
    assert.equal(await store.countUserTurns(sql, conversationId), 10, 'countUserTurns sees all 10 user turns');

    const capped = await handleSupportMessage({
      body: { message: 'One turn past the cap', conversationId },
      session: null,
      clientIp: () => '198.51.100.22',
      env,
      sql,
      deliver: async () => ({ ok: true }),
      fetch: scriptedFetch([]),
      now: new Date(NOW.getTime() + 11 * 61_000),
    });
    assert.equal(capped.status, 429);
    assert.equal(capped.body.reason, 'ticket-turn-cap');
  });

  it('fails closed with 503 when countUserTurns throws or returns non-integer', async () => {
    for (const mode of ['throw', 'corrupt']) {
      const base = supportSql();
      const brokenSql = async (strings, ...values) => {
        if (strings.join(' ').toLowerCase().includes('count(*)::int as count')) {
          if (mode === 'throw') throw new Error('db count failed');
          return [{ count: 'not-an-int' }];
        }
        return base(strings, ...values);
      };
      const res = await handleSupportMessage({
        body: { message: 'How much is Full Scan?' },
        session: null,
        clientIp: () => '198.51.100.44',
        env: { SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0' },
        sql: brokenSql,
        deliver: async () => ({ ok: true }),
        fetch: scriptedFetch([]),
        now: NOW,
      });
      assert.equal(res.status, 503, `mode=${mode}`);
      assert.equal(res.body.reason, 'ledger-unavailable');
      assert.equal(res.body.notChecked, true);
      assert.equal(base.state.messages.length, 0, 'no message stored when turn quota check fails closed');
    }
  });

  it('handleChat fails closed to stateless mode (zero DB calls) on misconfigured policy and admin-report stays in sync', async () => {
    const sql = supportSql();
    let gotSql = 0;
    const res = await handleChat({
      body: { message: 'How much is Full Scan?' },
      session: null,
      clientIp: () => '198.51.100.10',
      env: { SESSION_SECRET: SECRET, [AGENT_ENABLED_ENV]: '1', [DAILY_AI_BUDGET_ENV]: '1e308' },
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

    const report = await supportReport({
      sql: supportSql(),
      env: { [AGENT_ENABLED_ENV]: '0', [RETENTION_DAYS_ENV]: '45', [DAILY_AI_BUDGET_ENV]: '7.25' },
      now: NOW,
    });
    assert.equal(report.config.state, 'ok');
    assert.equal(report.config.policy.retentionDays, 45);
    assert.equal(report.config.dailyCapUsd, report.config.policy.dailyAiBudgetUsd);
    assert.equal(report.config.policy.dailyAiBudgetUsd, 7.25);

    for (const name of [AGENT_ENABLED_ENV, RETENTION_DAYS_ENV, DAILY_AI_BUDGET_ENV, MAX_TICKETS_PER_DAY_ENV, MAX_TICKETS_PER_IP_ENV, MAX_TURNS_PER_TICKET_ENV]) {
      assert.ok(OPTIONAL.includes(name), `${name} registered in env-catalogue OPTIONAL`);
      assert.ok(typeof OPTIONAL_WHY[name] === 'string' && OPTIONAL_WHY[name].trim().length > 0, `${name} has OPTIONAL_WHY`);
    }
    assert.equal(OPTIONAL.includes('GATETEST_SUPPORT_DAILY_AI_CAP_USD'), false, 'no duplicate AI cap env var');
  });
});
