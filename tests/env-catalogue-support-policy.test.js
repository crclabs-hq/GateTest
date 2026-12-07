import { describe, test, expect } from 'bun:test';
import catalogue from '../website/app/lib/env-catalogue.js';

const { REQUIRED, IMPORTANT, OPTIONAL, OPTIONAL_WHY } = catalogue;

function getOptionalWhy(name) {
  if (OPTIONAL_WHY instanceof Map) {
    return OPTIONAL_WHY.get(name);
  }
  return OPTIONAL_WHY[name];
}

function getOptionalWhyEntries() {
  if (OPTIONAL_WHY instanceof Map) {
    return Array.from(OPTIONAL_WHY.entries());
  }
  return Object.entries(OPTIONAL_WHY);
}

const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;

const SUPPORT_POLICY_ENV_VARS = [
  'GATETEST_SUPPORT_AGENT_ENABLED',
  'GATETEST_SUPPORT_RETENTION_DAYS',
  'GATETEST_SUPPORT_DAILY_AI_BUDGET_USD',
  'GATETEST_SUPPORT_DAILY_AI_CAP_USD',
  'GATETEST_SUPPORT_MAX_TURNS_PER_TICKET',
  'GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_CONVERSATION',
  'GATETEST_SUPPORT_MAX_MODEL_CALLS_PER_IP_PER_DAY',
  'GATETEST_SUPPORT_MAX_ESCALATIONS_PER_CONVERSATION',
  'GATETEST_SUPPORT_MAX_ESCALATIONS_PER_IP_PER_DAY',
  'GATETEST_SUPPORT_MAX_TICKETS_PER_DAY',
  'GATETEST_SUPPORT_MAX_TICKETS_PER_IP_PER_DAY',
];

describe('env-catalogue structure and invariants', () => {
  test('exports REQUIRED, IMPORTANT, OPTIONAL, and OPTIONAL_WHY with valid shapes', () => {
    expect(Array.isArray(REQUIRED)).toBe(true);
    expect(REQUIRED.length).toBeGreaterThan(0);
    for (const entry of REQUIRED) {
      expect(typeof entry.name).toBe('string');
      expect(entry.name).toMatch(ENV_NAME_PATTERN);
      expect(typeof entry.why).toBe('string');
      expect(entry.why.trim().length).toBeGreaterThan(0);
    }

    expect(Array.isArray(IMPORTANT)).toBe(true);
    expect(IMPORTANT.length).toBeGreaterThan(0);
    for (const entry of IMPORTANT) {
      expect(typeof entry.name).toBe('string');
      expect(entry.name).toMatch(ENV_NAME_PATTERN);
      expect(typeof entry.why).toBe('string');
      expect(entry.why.trim().length).toBeGreaterThan(0);
      expect(typeof entry.function).toBe('string');
      expect(entry.function.trim().length).toBeGreaterThan(0);
    }

    expect(Array.isArray(OPTIONAL)).toBe(true);
    expect(OPTIONAL.length).toBeGreaterThan(0);
    for (const name of OPTIONAL) {
      expect(typeof name).toBe('string');
      expect(name).toMatch(ENV_NAME_PATTERN);
    }

    expect(OPTIONAL_WHY).toBeDefined();
    expect(typeof OPTIONAL_WHY).toBe('object');
    expect(OPTIONAL_WHY).not.toBeNull();
  });

  test('has no duplicate env var names within any tier and keeps tiers disjoint', () => {
    const requiredNames = REQUIRED.map((entry) => entry.name);
    const importantNames = IMPORTANT.map((entry) => entry.name);

    expect(new Set(requiredNames).size).toBe(requiredNames.length);
    expect(new Set(importantNames).size).toBe(importantNames.length);
    expect(new Set(OPTIONAL).size).toBe(OPTIONAL.length);

    const requiredSet = new Set(requiredNames);
    const importantSet = new Set(importantNames);

    for (const name of importantNames) {
      expect(requiredSet.has(name)).toBe(false);
    }
    for (const name of OPTIONAL) {
      expect(requiredSet.has(name)).toBe(false);
      expect(importantSet.has(name)).toBe(false);
    }
  });

  test('every OPTIONAL_WHY entry maps a known OPTIONAL name to a non-empty explanation', () => {
    const optionalSet = new Set(OPTIONAL);
    const entries = getOptionalWhyEntries();
    expect(entries.length).toBeGreaterThan(0);

    for (const [name, why] of entries) {
      expect(optionalSet.has(name)).toBe(true);
      expect(typeof why).toBe('string');
      expect(why.trim().length).toBeGreaterThan(0);
    }
  });
});

describe('env-catalogue support agent policy and guard entries (GT-F.14)', () => {
  test('registers all support agent policy, retention, AI cap, and ticket cap env vars as OPTIONAL', () => {
    const requiredSet = new Set(REQUIRED.map((entry) => entry.name));
    const importantSet = new Set(IMPORTANT.map((entry) => entry.name));
    const optionalSet = new Set(OPTIONAL);

    for (const name of SUPPORT_POLICY_ENV_VARS) {
      expect(optionalSet.has(name)).toBe(true);
      expect(requiredSet.has(name)).toBe(false);
      expect(importantSet.has(name)).toBe(false);

      const why = getOptionalWhy(name);
      expect(typeof why).toBe('string');
      expect(why.trim().length).toBeGreaterThan(0);
    }
  });

  test('documents fail-closed behavior for GATETEST_SUPPORT_DAILY_AI_CAP_USD', () => {
    const why = getOptionalWhy('GATETEST_SUPPORT_DAILY_AI_CAP_USD');
    expect(why).toContain('lib/support/policy.js');
    expect(why).toContain('5.00 USD');
    expect(why).toContain('fail closed');
  });

  test('documents fail-closed behavior for GATETEST_SUPPORT_MAX_TURNS_PER_TICKET', () => {
    const why = getOptionalWhy('GATETEST_SUPPORT_MAX_TURNS_PER_TICKET');
    expect(why).toContain('lib/support/policy.js');
    expect(why).toContain('20');
    expect(why).toContain('fail closed');
  });

  test('documents privacy gate, retention window, and ticket caps for the support agent', () => {
    const enabledWhy = getOptionalWhy('GATETEST_SUPPORT_AGENT_ENABLED');
    expect(enabledWhy).toContain('lib/support/chat-handler.js');
    expect(enabledWhy).toContain('1');

    const retentionWhy = getOptionalWhy('GATETEST_SUPPORT_RETENTION_DAYS');
    expect(retentionWhy).toContain('lib/support/store.js');

    const dailyTicketsWhy = getOptionalWhy('GATETEST_SUPPORT_MAX_TICKETS_PER_DAY');
    expect(dailyTicketsWhy).toContain('DEFAULT_MAX_TICKETS_PER_DAY');

    const perIpTicketsWhy = getOptionalWhy('GATETEST_SUPPORT_MAX_TICKETS_PER_IP_PER_DAY');
    expect(perIpTicketsWhy).toContain('DEFAULT_MAX_TICKETS_PER_IP_PER_DAY');
  });
});
