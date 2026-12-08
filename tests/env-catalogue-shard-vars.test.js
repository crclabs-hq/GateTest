import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const catalogue = require('../website/app/lib/env-catalogue.js');

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

const extractNames = (collection) =>
  Array.from(collection, (entry) => (typeof entry === 'string' ? entry : entry?.name)).filter(
    (name) => typeof name === 'string' && name.length > 0,
  );

const toWhyMap = (optionalWhy) => {
  if (optionalWhy instanceof Map) return optionalWhy;
  return new Map(Object.entries(optionalWhy));
};

describe('env-catalogue shard and queue configuration', () => {
  const { REQUIRED, IMPORTANT, OPTIONAL, OPTIONAL_WHY, IGNORED } = catalogue;

  test('registers GATETEST_WORKER_SHARDS and GATETEST_SCAN_QUEUE_SHARD_COUNT as optional queue vars', () => {
    const shardVars = ['GATETEST_WORKER_SHARDS', 'GATETEST_SCAN_QUEUE_SHARD_COUNT'];
    const requiredNames = new Set(extractNames(REQUIRED));
    const importantNames = new Set(extractNames(IMPORTANT));
    const ignoredNames = new Set(IGNORED ? extractNames(IGNORED) : []);
    const whyMap = toWhyMap(OPTIONAL_WHY);

    for (const name of shardVars) {
      expect(OPTIONAL).toContain(name);
      expect(requiredNames.has(name)).toBe(false);
      expect(importantNames.has(name)).toBe(false);
      expect(ignoredNames.has(name)).toBe(false);

      const why = whyMap.get(name);
      expect(typeof why).toBe('string');
      expect(why.trim().length).toBeGreaterThan(0);
    }
  });

  test('keeps hosted scan queue tunables grouped in OPTIONAL', () => {
    const queueVars = [
      'GATETEST_SCAN_CONCURRENCY',
      'GATETEST_QUEUE_PAUSED',
      'GATETEST_TENANT_DAILY_SCAN_QUOTA',
      'GATETEST_WORKER_SHARDS',
      'GATETEST_SCAN_QUEUE_SHARD_COUNT',
      'GATETEST_ENGINE_WORKER_HEAP_MB',
    ];

    for (const name of queueVars) {
      expect(OPTIONAL).toContain(name);
    }
  });

  test('exports well-formed REQUIRED, IMPORTANT, and OPTIONAL catalogue lists', () => {
    expect(Array.isArray(REQUIRED)).toBe(true);
    expect(REQUIRED.length).toBeGreaterThan(0);
    for (const entry of REQUIRED) {
      expect(entry.name).toMatch(ENV_NAME_RE);
      expect(typeof entry.why).toBe('string');
      expect(entry.why.trim().length).toBeGreaterThan(0);
    }

    const requiredNames = extractNames(REQUIRED);
    for (const coreVar of [
      'ANTHROPIC_API_KEY',
      'DATABASE_URL',
      'SESSION_SECRET',
      'STRIPE_SECRET_KEY',
      'NEXT_PUBLIC_BASE_URL',
    ]) {
      expect(requiredNames).toContain(coreVar);
    }

    expect(Array.isArray(IMPORTANT)).toBe(true);
    expect(IMPORTANT.length).toBeGreaterThan(0);
    for (const entry of IMPORTANT) {
      expect(entry.name).toMatch(ENV_NAME_RE);
      expect(typeof entry.why).toBe('string');
      expect(entry.why.trim().length).toBeGreaterThan(0);
      expect(typeof entry.function).toBe('string');
      expect(entry.function.trim().length).toBeGreaterThan(0);
    }

    expect(Array.isArray(OPTIONAL)).toBe(true);
    expect(OPTIONAL.length).toBeGreaterThan(0);
    for (const name of OPTIONAL) {
      expect(typeof name).toBe('string');
      expect(name).toMatch(ENV_NAME_RE);
    }
  });

  test('maintains 1:1 OPTIONAL_WHY coverage for every OPTIONAL variable', () => {
    expect(OPTIONAL_WHY).toBeDefined();
    const whyMap = toWhyMap(OPTIONAL_WHY);
    const optionalSet = new Set(OPTIONAL);

    for (const name of OPTIONAL) {
      const why = whyMap.get(name);
      expect(typeof why).toBe('string');
      expect(why.trim().length).toBeGreaterThan(0);
    }

    for (const key of whyMap.keys()) {
      expect(optionalSet.has(key)).toBe(true);
    }
  });

  test('has no duplicate or overlapping variable names across tiers', () => {
    const tiers = [
      ['REQUIRED', extractNames(REQUIRED)],
      ['IMPORTANT', extractNames(IMPORTANT)],
      ['OPTIONAL', extractNames(OPTIONAL)],
    ];
    if (IGNORED) {
      tiers.push(['IGNORED', extractNames(IGNORED)]);
    }

    const seen = new Map();
    for (const [tierName, names] of tiers) {
      const localSeen = new Set();
      for (const name of names) {
        expect(localSeen.has(name)).toBe(false);
        localSeen.add(name);

        expect(seen.has(name)).toBe(false);
        seen.set(name, tierName);
      }
    }
  });
});
