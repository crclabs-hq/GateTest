'use strict';

// Covers the catalogue data in ../env-catalogue.js.
// NOT covered: the runtime logic that relaxes requirements while sales are
// paused or in BYOK mode. The source supplied when these tests were written was
// truncated before that code and the export list, so add those cases separately.

const { describe, test, expect } = require('bun:test');
const { REQUIRED, IMPORTANT, OPTIONAL } = require('../env-catalogue');

const requiredNames = REQUIRED.map((entry) => entry.name);
const importantNames = IMPORTANT.map((entry) => entry.name);
const allNames = [...requiredNames, ...importantNames, ...OPTIONAL];
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

describe('env catalogue shape', () => {
  test('every REQUIRED entry has a name and a reason', () => {
    for (const entry of REQUIRED) {
      expect(entry.name).toMatch(ENV_NAME);
      expect(typeof entry.why).toBe('string');
      expect(entry.why.trim().length).toBeGreaterThan(0);
    }
  });

  test('every IMPORTANT entry has a name, a reason and the function it degrades', () => {
    for (const entry of IMPORTANT) {
      expect(entry.name).toMatch(ENV_NAME);
      expect(typeof entry.why).toBe('string');
      expect(entry.why.trim().length).toBeGreaterThan(0);
      expect(typeof entry.function).toBe('string');
      expect(entry.function.trim().length).toBeGreaterThan(0);
    }
  });

  test('OPTIONAL stays a plain list of variable names', () => {
    for (const name of OPTIONAL) {
      expect(typeof name).toBe('string');
      expect(name).toMatch(ENV_NAME);
    }
  });

  test('no variable is listed twice, within a tier or across tiers', () => {
    const duplicates = allNames.filter((name, index) => allNames.indexOf(name) !== index);
    expect(duplicates).toEqual([]);
  });
});

describe('env catalogue classification', () => {
  test('REQUIRED holds exactly the core-flow variables', () => {
    expect([...requiredNames].sort()).toEqual([
      'ANTHROPIC_API_KEY',
      'DATABASE_URL',
      'NEXT_PUBLIC_BASE_URL',
      'SESSION_SECRET',
      'STRIPE_SECRET_KEY',
    ]);
  });

  // The sales gate picks payment-flow entries by the word "payment" in `why`,
  // so rewording a reason can silently change what a paused deployment requires.
  test('only STRIPE_SECRET_KEY is worded as a payment-flow requirement', () => {
    const paymentGated = REQUIRED.filter((entry) => /\bpayment\b/i.test(entry.why)).map(
      (entry) => entry.name,
    );
    expect(paymentGated).toEqual(['STRIPE_SECRET_KEY']);
  });

  test('the sales and AI mode switches are optional, never required', () => {
    for (const name of ['GATETEST_SALES_PAUSED', 'GATETEST_AI_MODE', 'GATETEST_BYOK_API_KEY']) {
      expect(OPTIONAL).toContain(name);
      expect(requiredNames).not.toContain(name);
      expect(importantNames).not.toContain(name);
    }
  });

  test('GitHub App credentials are IMPORTANT so a Merjax-only deployment can be ready', () => {
    for (const name of ['GATETEST_APP_ID', 'GATETEST_PRIVATE_KEY']) {
      expect(importantNames).toContain(name);
      expect(requiredNames).not.toContain(name);
    }
  });

  test('the unused Stripe publishable key is not requested', () => {
    expect(allNames).not.toContain('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY');
  });
});
