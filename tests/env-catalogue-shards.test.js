import { describe, expect, test } from 'bun:test';
import catalogue from '../website/app/lib/env-catalogue.js';

const { REQUIRED, IMPORTANT, OPTIONAL, OPTIONAL_WHY, IGNORED } = catalogue;

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

function lookupWhy(table, name) {
  if (table instanceof Map) return table.get(name);
  if (table && typeof table === 'object') return table[name];
  return undefined;
}

function toNameList(value) {
  if (Array.isArray(value)) return value;
  if (value instanceof Set) return Array.from(value);
  return [];
}

describe('env-catalogue', () => {
  test('registers queue shard variables as OPTIONAL with explanations', () => {
    const shardVars = [
      'GATETEST_WORKER_SHARDS',
      'GATETEST_SCAN_QUEUE_SHARD_COUNT',
    ];

    const requiredNames = new Set(REQUIRED.map((entry) => entry.name));
    const importantNames = new Set(IMPORTANT.map((entry) => entry.name));
    const ignoredNames = new Set(toNameList(IGNORED));

    for (const name of shardVars) {
      expect(OPTIONAL).toContain(name);
      expect(requiredNames.has(name)).toBe(false);
      expect(importantNames.has(name)).toBe(false);
      expect(ignoredNames.has(name)).toBe(false);

      const why = lookupWhy(OPTIONAL_WHY, name);
      expect(typeof why).toBe('string');
      expect(why.trim().length).toBeGreaterThan(0);
    }
  });

  test('REQUIRED entries have unique valid names and non-empty why descriptions', () => {
    expect(Array.isArray(REQUIRED)).toBe(true);
    expect(REQUIRED.length).toBeGreaterThan(0);

    const seen = new Set();
    for (const entry of REQUIRED) {
      expect(typeof entry.name).toBe('string');
      expect(entry.name).toMatch(ENV_NAME_RE);
      expect(seen.has(entry.name)).toBe(false);
      seen.add(entry.name);

      expect(typeof entry.why).toBe('string');
      expect(entry.why.trim().length).toBeGreaterThan(0);
    }

    for (const core of [
      'ANTHROPIC_API_KEY',
      'DATABASE_URL',
      'SESSION_SECRET',
      'STRIPE_SECRET_KEY',
      'NEXT_PUBLIC_BASE_URL',
    ]) {
      expect(seen.has(core)).toBe(true);
    }
  });

  test('IMPORTANT entries have unique valid names, why, and function metadata', () => {
    expect(Array.isArray(IMPORTANT)).toBe(true);
    expect(IMPORTANT.length).toBeGreaterThan(0);

    const seen = new Set();
    for (const entry of IMPORTANT) {
      expect(typeof entry.name).toBe('string');
      expect(entry.name).toMatch(ENV_NAME_RE);
      expect(seen.has(entry.name)).toBe(false);
      seen.add(entry.name);

      expect(typeof entry.why).toBe('string');
      expect(entry.why.trim().length).toBeGreaterThan(0);
      expect(typeof entry.function).toBe('string');
      expect(entry.function.trim().length).toBeGreaterThan(0);
    }
  });

  test('OPTIONAL entries are unique valid env var names with matching OPTIONAL_WHY entries', () => {
    expect(Array.isArray(OPTIONAL)).toBe(true);
    expect(OPTIONAL.length).toBeGreaterThan(0);

    const seen = new Set();
    for (const name of OPTIONAL) {
      expect(typeof name).toBe('string');
      expect(name).toMatch(ENV_NAME_RE);
      expect(seen.has(name)).toBe(false);
      seen.add(name);

      const why = lookupWhy(OPTIONAL_WHY, name);
      expect(typeof why).toBe('string');
      expect(why.trim().length).toBeGreaterThan(0);
    }
  });

  test('REQUIRED, IMPORTANT, OPTIONAL, and IGNORED lists are mutually disjoint', () => {
    const tiers = [
      ['REQUIRED', REQUIRED.map((entry) => entry.name)],
      ['IMPORTANT', IMPORTANT.map((entry) => entry.name)],
      ['OPTIONAL', OPTIONAL],
    ];
    const ignoredList = toNameList(IGNORED);
    if (ignoredList.length > 0) {
      tiers.push(['IGNORED', ignoredList]);
    }

    const ownerByName = new Map();
    for (const [tierName, names] of tiers) {
      for (const name of names) {
        expect(ownerByName.has(name)).toBe(false);
        ownerByName.set(name, tierName);
      }
    }
  });
});
