'use strict';

import { describe, expect, test } from 'bun:test';
import {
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
} from '../policy.js';

describe('support policy constants', () => {
  test('exports frozen quota reasons and expected default bounds', () => {
    expect(Object.isFrozen(QUOTA_REASONS)).toBe(true);
    expect(QUOTA_REASONS).toEqual({
      ok: 'ok',
      disabled: 'disabled',
      misconfigured: 'misconfigured',
      ledgerUnavailable: 'ledger-unavailable',
      dailyAiCap: 'daily-ai-cap',
      dailyTicketCap: 'daily-ticket-cap',
      ticketTurnCap: 'ticket-turn-cap',
    });
    expect(DEFAULT_RETENTION_DAYS).toBe(30);
    expect(MIN_RETENTION_DAYS).toBe(1);
    expect(MAX_RETENTION_DAYS).toBe(365);
    expect(DEFAULT_DAILY_AI_BUDGET_USD).toBe(5);
    expect(DEFAULT_MAX_TICKETS_PER_USER_PER_DAY).toBe(10);
    expect(DEFAULT_MAX_TURNS_PER_TICKET).toBe(20);
    expect(PRIVACY_NOTICE_VERSION).toBe('2026-12-07.v1');
  });
});

describe('formatPrivacyNotice', () => {
  test('returns stateless notice whenever disabled, even if config is invalid', () => {
    const text = formatPrivacyNotice({ enabled: false, valid: false, retentionDays: null });
    expect(text).toBe(
      'Support chat is currently in stateless mode: answers come only from published product information and nothing you type is stored.',
    );
  });

  test('returns paused notice when enabled with invalid config or non-integer retentionDays', () => {
    const expected =
      'Support chat policy configuration is invalid; storage and automated AI responses are paused until the operator corrects it.';
    expect(formatPrivacyNotice({ enabled: true, valid: false, retentionDays: 30 })).toBe(expected);
    expect(formatPrivacyNotice({ enabled: true, valid: true, retentionDays: null })).toBe(expected);
    expect(formatPrivacyNotice({ enabled: true, valid: true, retentionDays: 7.5 })).toBe(expected);
  });

  test('formats singular day and plural days accurately when enabled and valid', () => {
    expect(formatPrivacyNotice({ enabled: true, valid: true, retentionDays: 1 })).toBe(
      'Support chat stores your conversation to continue the thread and hand off unresolved issues to a person. Credentials and payment card numbers are redacted before storage, and conversations are retained for up to 1 day after the last message.',
    );
    expect(formatPrivacyNotice({ enabled: true, valid: true, retentionDays: 30 })).toBe(
      'Support chat stores your conversation to continue the thread and hand off unresolved issues to a person. Credentials and payment card numbers are redacted before storage, and conversations are retained for up to 30 days after the last message.',
    );
  });
});

describe('resolveSupportAgentPolicy', () => {
  test('defaults to stateless OFF with valid defaults and frozen output', () => {
    const policy = resolveSupportAgentPolicy({});
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.errors)).toBe(true);
    expect(policy).toEqual({
      enabled: false,
      stateless: true,
      valid: true,
      errors: [],
      retentionDays: DEFAULT_RETENTION_DAYS,
      dailyAiBudgetUsd: DEFAULT_DAILY_AI_BUDGET_USD,
      maxTicketsPerUserPerDay: DEFAULT_MAX_TICKETS_PER_USER_PER_DAY,
      maxTurnsPerTicket: DEFAULT_MAX_TURNS_PER_TICKET,
      privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
      privacyNoticeText:
        'Support chat is currently in stateless mode: answers come only from published product information and nothing you type is stored.',
    });
  });

  test('handles non-object env input safely as empty defaults', () => {
    const fromNull = resolveSupportAgentPolicy(null);
    const fromString = resolveSupportAgentPolicy('not-an-env');
    expect(fromNull.enabled).toBe(false);
    expect(fromNull.valid).toBe(true);
    expect(fromNull.retentionDays).toBe(DEFAULT_RETENTION_DAYS);
    expect(fromString.enabled).toBe(false);
    expect(fromString.valid).toBe(true);
  });

  test('enforces strict exact "1" privacy gate for enabling the agent', () => {
    expect(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1' }).enabled).toBe(true);
    expect(resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: '1' }).stateless).toBe(false);

    for (const nonExact of ['0', '', 'true', 'yes', ' 1 ', '1 ', 1, true]) {
      const policy = resolveSupportAgentPolicy({ [AGENT_ENABLED_ENV]: nonExact });
      expect(policy.enabled).toBe(false);
      expect(policy.stateless).toBe(true);
    }
  });

  test('parses valid configured limits, trims whitespace, and rounds USD cap to 6 decimals', () => {
    const policy = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [RETENTION_DAYS_ENV]: ' 1 ',
      [DAILY_AI_CAP_USD_ENV]: ' 1.2345678 ',
      [MAX_TICKETS_PER_DAY_ENV]: ' 25 ',
      [MAX_TURNS_PER_TICKET_ENV]: ' 40 ',
    });

    expect(policy.valid).toBe(true);
    expect(policy.errors).toEqual([]);
    expect(policy.retentionDays).toBe(1);
    expect(policy.dailyAiBudgetUsd).toBe(1.234568);
    expect(policy.maxTicketsPerUserPerDay).toBe(25);
    expect(policy.maxTurnsPerTicket).toBe(40);
    expect(policy.privacyNoticeText).toContain('up to 1 day after the last message.');
  });

  test('accepts retention window boundaries (1 and 365) and whitespace-only fallback to defaults', () => {
    const minPolicy = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [RETENTION_DAYS_ENV]: String(MIN_RETENTION_DAYS),
    });
    const maxPolicy = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [RETENTION_DAYS_ENV]: String(MAX_RETENTION_DAYS),
    });
    const blankPolicy = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [RETENTION_DAYS_ENV]: '   ',
      [DAILY_AI_CAP_USD_ENV]: '  ',
      [MAX_TICKETS_PER_DAY_ENV]: '  ',
      [MAX_TURNS_PER_TICKET_ENV]: '  ',
    });

    expect(minPolicy.valid).toBe(true);
    expect(minPolicy.retentionDays).toBe(1);
    expect(maxPolicy.valid).toBe(true);
    expect(maxPolicy.retentionDays).toBe(365);
    expect(maxPolicy.privacyNoticeText).toContain('up to 365 days after the last message.');
    expect(blankPolicy.valid).toBe(true);
    expect(blankPolicy.retentionDays).toBe(DEFAULT_RETENTION_DAYS);
    expect(blankPolicy.dailyAiBudgetUsd).toBe(DEFAULT_DAILY_AI_BUDGET_USD);
    expect(blankPolicy.maxTicketsPerUserPerDay).toBe(DEFAULT_MAX_TICKETS_PER_USER_PER_DAY);
    expect(blankPolicy.maxTurnsPerTicket).toBe(DEFAULT_MAX_TURNS_PER_TICKET);
  });

  test('uses DAILY_AI_BUDGET_FALLBACK_ENV when primary is unset, and prioritizes primary when set', () => {
    const fromFallback = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [DAILY_AI_BUDGET_FALLBACK_ENV]: '12.5',
    });
    expect(fromFallback.valid).toBe(true);
    expect(fromFallback.dailyAiBudgetUsd).toBe(12.5);

    const primaryWins = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [DAILY_AI_CAP_USD_ENV]: '3.25',
      [DAILY_AI_BUDGET_FALLBACK_ENV]: '12.5',
    });
    expect(primaryWins.valid).toBe(true);
    expect(primaryWins.dailyAiBudgetUsd).toBe(3.25);

    const invalidPrimaryFailsClosed = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [DAILY_AI_CAP_USD_ENV]: '-2',
      [DAILY_AI_BUDGET_FALLBACK_ENV]: '12.5',
    });
    expect(invalidPrimaryFailsClosed.valid).toBe(false);
    expect(invalidPrimaryFailsClosed.dailyAiBudgetUsd).toBeNull();
    expect(invalidPrimaryFailsClosed.errors).toEqual([
      `${DAILY_AI_CAP_USD_ENV} must be a positive finite USD amount`,
    ]);
  });

  test('fails closed and collects all validation errors for invalid env values', () => {
    const policy = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [RETENTION_DAYS_ENV]: '366',
      [DAILY_AI_BUDGET_FALLBACK_ENV]: '0',
      [MAX_TICKETS_PER_DAY_ENV]: '2.5',
      [MAX_TURNS_PER_TICKET_ENV]: '0',
    });

    expect(policy.enabled).toBe(true);
    expect(policy.valid).toBe(false);
    expect(policy.retentionDays).toBeNull();
    expect(policy.dailyAiBudgetUsd).toBeNull();
    expect(policy.maxTicketsPerUserPerDay).toBeNull();
    expect(policy.maxTurnsPerTicket).toBeNull();
    expect(policy.errors).toEqual([
      `${RETENTION_DAYS_ENV} must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}`,
      `${DAILY_AI_BUDGET_FALLBACK_ENV} must be a positive finite USD amount`,
      `${MAX_TICKETS_PER_DAY_ENV} must be an integer between 1 and ${Number.MAX_SAFE_INTEGER}`,
      `${MAX_TURNS_PER_TICKET_ENV} must be an integer between 1 and ${Number.MAX_SAFE_INTEGER}`,
    ]);
    expect(policy.privacyNoticeText).toBe(
      'Support chat policy configuration is invalid; storage and automated AI responses are paused until the operator corrects it.',
    );
  });

  test('rejects non-finite and below-minimum values', () => {
    const zeroRetention = resolveSupportAgentPolicy({ [RETENTION_DAYS_ENV]: '0' });
    const infBudget = resolveSupportAgentPolicy({ [DAILY_AI_CAP_USD_ENV]: 'Infinity' });
    const nanBudget = resolveSupportAgentPolicy({ [DAILY_AI_CAP_USD_ENV]: 'NaN' });
    const nonNumericTickets = resolveSupportAgentPolicy({ [MAX_TICKETS_PER_DAY_ENV]: 'ten' });

    expect(zeroRetention.valid).toBe(false);
    expect(infBudget.valid).toBe(false);
    expect(nanBudget.valid).toBe(false);
    expect(nonNumericTickets.valid).toBe(false);
  });
});

describe('evaluateSupportQuota', () => {
  const enabledPolicy = resolveSupportAgentPolicy({
    [AGENT_ENABLED_ENV]: '1',
    [DAILY_AI_CAP_USD_ENV]: '5',
    [MAX_TICKETS_PER_DAY_ENV]: '10',
    [MAX_TURNS_PER_TICKET_ENV]: '20',
  });

  test('fails closed as misconfigured when policy is missing or not an object', () => {
    expect(evaluateSupportQuota()).toEqual({ allowed: false, reason: QUOTA_REASONS.misconfigured });
    expect(evaluateSupportQuota({ policy: null })).toEqual({ allowed: false, reason: QUOTA_REASONS.misconfigured });
    expect(evaluateSupportQuota({ policy: 'invalid' })).toEqual({
      allowed: false,
      reason: QUOTA_REASONS.misconfigured,
    });
  });

  test('fails closed as disabled (stateless) when policy.enabled is not strictly true', () => {
    const disabledInvalidPolicy = resolveSupportAgentPolicy({ [RETENTION_DAYS_ENV]: '999' });
    expect(evaluateSupportQuota({ policy: disabledInvalidPolicy, ledgerAvailable: false })).toEqual({
      allowed: false,
      reason: QUOTA_REASONS.disabled,
      stateless: true,
    });
  });

  test('fails closed as misconfigured when enabled policy is invalid or has malformed caps', () => {
    const invalidPolicy = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [DAILY_AI_CAP_USD_ENV]: '-5',
    });
    const res = evaluateSupportQuota({ policy: invalidPolicy });
    expect(res).toEqual({
      allowed: false,
      reason: QUOTA_REASONS.misconfigured,
      errors: [`${DAILY_AI_CAP_USD_ENV} must be a positive finite USD amount`],
    });
    expect(res.errors).not.toBe(invalidPolicy.errors);

    expect(
      evaluateSupportQuota({
        policy: {
          enabled: true,
          valid: true,
          dailyAiBudgetUsd: 0,
          maxTicketsPerUserPerDay: 10,
          maxTurnsPerTicket: 20,
        },
      }),
    ).toEqual({ allowed: false, reason: QUOTA_REASONS.misconfigured, errors: [] });

    expect(
      evaluateSupportQuota({
        policy: {
          enabled: true,
          valid: true,
          dailyAiBudgetUsd: 5,
          maxTicketsPerUserPerDay: 1.5,
          maxTurnsPerTicket: 20,
        },
      }),
    ).toEqual({ allowed: false, reason: QUOTA_REASONS.misconfigured, errors: [] });

    expect(
      evaluateSupportQuota({
        policy: {
          enabled: true,
          valid: true,
          dailyAiBudgetUsd: 5,
          maxTicketsPerUserPerDay: 10,
          maxTurnsPerTicket: 0,
        },
      }),
    ).toEqual({ allowed: false, reason: QUOTA_REASONS.misconfigured, errors: [] });
  });

  test('fails closed with notChecked: true when ledger is unavailable or counters are invalid', () => {
    const expected = { allowed: false, reason: QUOTA_REASONS.ledgerUnavailable, notChecked: true };

    expect(evaluateSupportQuota({ policy: enabledPolicy, ledgerAvailable: false })).toEqual(expected);
    expect(evaluateSupportQuota({ policy: enabledPolicy, ledgerAvailable: null })).toEqual(expected);
    expect(evaluateSupportQuota({ policy: enabledPolicy, dailyAiSpentUsd: -0.01 })).toEqual(expected);
    expect(evaluateSupportQuota({ policy: enabledPolicy, dailyAiSpentUsd: Number.NaN })).toEqual(expected);
    expect(evaluateSupportQuota({ policy: enabledPolicy, dailyAiSpentUsd: Number.POSITIVE_INFINITY })).toEqual(
      expected,
    );
    expect(evaluateSupportQuota({ policy: enabledPolicy, dailyAiSpentUsd: '1' })).toEqual(expected);
    expect(evaluateSupportQuota({ policy: enabledPolicy, userTicketsToday: -1 })).toEqual(expected);
    expect(evaluateSupportQuota({ policy: enabledPolicy, userTicketsToday: 1.5 })).toEqual(expected);
    expect(evaluateSupportQuota({ policy: enabledPolicy, ticketTurns: -1 })).toEqual(expected);
    expect(evaluateSupportQuota({ policy: enabledPolicy, ticketTurns: 2.2 })).toEqual(expected);
  });

  test('allows requests under all caps and reports exact remaining balances', () => {
    const fresh = evaluateSupportQuota({ policy: enabledPolicy });
    expect(fresh).toEqual({
      allowed: true,
      reason: QUOTA_REASONS.ok,
      remaining: {
        dailyAiBudgetUsd: 5,
        userTicketsToday: 10,
        ticketTurns: 20,
      },
    });

    const justUnder = evaluateSupportQuota({
      policy: enabledPolicy,
      dailyAiSpentUsd: 4.999999,
      userTicketsToday: 9,
      ticketTurns: 19,
    });
    expect(justUnder).toEqual({
      allowed: true,
      reason: QUOTA_REASONS.ok,
      remaining: {
        dailyAiBudgetUsd: 0.000001,
        userTicketsToday: 1,
        ticketTurns: 1,
      },
    });
  });

  test('avoids floating-point drift on fractional USD caps via micro-dollar math', () => {
    const fractionalPolicy = resolveSupportAgentPolicy({
      [AGENT_ENABLED_ENV]: '1',
      [DAILY_AI_CAP_USD_ENV]: '0.3',
    });

    const partial = evaluateSupportQuota({ policy: fractionalPolicy, dailyAiSpentUsd: 0.1 });
    expect(partial.allowed).toBe(true);
    expect(partial.remaining.dailyAiBudgetUsd).toBe(0.2);

    const atCap = evaluateSupportQuota({ policy: fractionalPolicy, dailyAiSpentUsd: 0.1 + 0.2 });
    expect(atCap.allowed).toBe(false);
    expect(atCap.reason).toBe(QUOTA_REASONS.dailyAiCap);
    expect(atCap.remaining.dailyAiBudgetUsd).toBe(0);
  });

  test('enforces daily AI cap, daily ticket cap, and ticket turn cap in deterministic precedence order', () => {
    const allExceeded = evaluateSupportQuota({
      policy: enabledPolicy,
      dailyAiSpentUsd: 7.5,
      userTicketsToday: 15,
      ticketTurns: 25,
    });
    expect(allExceeded).toEqual({
      allowed: false,
      reason: QUOTA_REASONS.dailyAiCap,
      remaining: {
        dailyAiBudgetUsd: 0,
        userTicketsToday: 0,
        ticketTurns: 0,
      },
    });

    const ticketAndTurnExceeded = evaluateSupportQuota({
      policy: enabledPolicy,
      dailyAiSpentUsd: 2,
      userTicketsToday: 10,
      ticketTurns: 20,
    });
    expect(ticketAndTurnExceeded).toEqual({
      allowed: false,
      reason: QUOTA_REASONS.dailyTicketCap,
      remaining: {
        dailyAiBudgetUsd: 3,
        userTicketsToday: 0,
        ticketTurns: 0,
      },
    });

    const turnExceeded = evaluateSupportQuota({
      policy: enabledPolicy,
      dailyAiSpentUsd: 2,
      userTicketsToday: 4,
      ticketTurns: 20,
    });
    expect(turnExceeded).toEqual({
      allowed: false,
      reason: QUOTA_REASONS.ticketTurnCap,
      remaining: {
        dailyAiBudgetUsd: 3,
        userTicketsToday: 6,
        ticketTurns: 0,
      },
    });
  });
});
