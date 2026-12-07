'use strict';

const { describe, test, expect, beforeEach, afterEach, spyOn } = require('bun:test');
const licensedModules = require('../core/licensed-modules');
const licenseClient = require('../core/license-client');
const { allPackEntitlements } = require('../core/paid-packs');

const {
  LICENSED_MODULES,
  KEY_ENV_VAR,
  NOT_CHECKED_NO_KEY,
  isLicensed,
  entitlementFor,
  requiredLicensedModules,
  allEntitlements,
  grantFirstParty,
  isFirstPartyGranted,
  _revokeFirstParty,
  resolveEntitlements,
} = licensedModules;

const OFFLINE_ENV = licenseClient.OFFLINE_TOKEN_ENV_VAR;

describe('licensed-modules', () => {
  let verifySpy = null;

  beforeEach(() => {
    _revokeFirstParty();
  });

  afterEach(() => {
    if (verifySpy) {
      verifySpy.mockRestore();
      verifySpy = null;
    }
    _revokeFirstParty();
  });

  describe('constants and lookups', () => {
    test('exports frozen LICENSED_MODULES registry and expected env/message constants', () => {
      expect(Object.isFrozen(LICENSED_MODULES)).toBe(true);
      expect(LICENSED_MODULES).toEqual({ noSlop: 'no-slop' });
      expect(KEY_ENV_VAR).toBe('GATETEST_API_KEY');
      expect(typeof OFFLINE_ENV).toBe('string');
      expect(OFFLINE_ENV.length).toBeGreaterThan(0);
      expect(NOT_CHECKED_NO_KEY).toContain('No-Slop Gate needs a GateTest key');
      expect(NOT_CHECKED_NO_KEY).not.toMatch(/https?:\/\//);
    });

    test('isLicensed and entitlementFor recognize only own licensed modules', () => {
      expect(isLicensed('noSlop')).toBe(true);
      expect(entitlementFor('noSlop')).toBe('no-slop');

      for (const name of ['security', '', null, undefined, 'toString', 'constructor', 'hasOwnProperty', '__proto__']) {
        expect(isLicensed(name)).toBe(false);
        expect(entitlementFor(name)).toBeNull();
      }
    });

    test('allEntitlements returns a fresh Set combining module and paid-pack entitlements', () => {
      const ents = allEntitlements();
      expect(ents).toBeInstanceOf(Set);
      for (const entitlement of Object.values(LICENSED_MODULES)) {
        expect(ents.has(entitlement)).toBe(true);
      }
      for (const packEntitlement of allPackEntitlements()) {
        expect(ents.has(packEntitlement)).toBe(true);
      }

      ents.add('mutated-test-entitlement');
      expect(allEntitlements().has('mutated-test-entitlement')).toBe(false);
    });
  });

  describe('requiredLicensedModules', () => {
    test('returns empty array when no licensed module or entitlement suite is requested', () => {
      expect(requiredLicensedModules()).toEqual([]);
      expect(requiredLicensedModules({})).toEqual([]);
      expect(requiredLicensedModules({ moduleName: 'security' })).toEqual([]);
      expect(requiredLicensedModules({ requestedModules: ['security', 'perf'] })).toEqual([]);
      expect(requiredLicensedModules({ suite: 'quick' })).toEqual([]);
      expect(requiredLicensedModules({ suite: 'standard' })).toEqual([]);
      expect(requiredLicensedModules({ suite: 'full' })).toEqual([]);
    });

    test('returns licensed module when explicitly named via moduleName, requestedModules, or suite', () => {
      expect(requiredLicensedModules({ moduleName: 'noSlop' })).toEqual(['noSlop']);
      expect(requiredLicensedModules({ moduleName: 'noSlop', suite: 'quick', requestedModules: ['other'] })).toEqual(['noSlop']);
      expect(requiredLicensedModules({ requestedModules: ['security', 'noSlop', 'perf'] })).toEqual(['noSlop']);
      expect(requiredLicensedModules({ suite: 'no-slop' })).toEqual(['noSlop']);
      expect(requiredLicensedModules({ requestedModules: [], suite: 'no-slop' })).toEqual(['noSlop']);
      expect(requiredLicensedModules({ moduleName: 'security', requestedModules: ['security'], suite: 'no-slop' })).toEqual(['noSlop']);
    });
  });

  describe('first-party grant lifecycle', () => {
    test('toggles process-local first-party grant via grantFirstParty and _revokeFirstParty', () => {
      expect(isFirstPartyGranted()).toBe(false);
      grantFirstParty();
      expect(isFirstPartyGranted()).toBe(true);
      _revokeFirstParty();
      expect(isFirstPartyGranted()).toBe(false);
    });
  });

  describe('resolveEntitlements', () => {
    test('grants hosted licensedModules and ignores unknown modules, first-party grant, and env credentials', async () => {
      grantFirstParty();
      verifySpy = spyOn(licenseClient, 'verify').mockResolvedValue({
        ok: true,
        entitlements: ['no-slop'],
        source: 'offline_token',
      });

      const result = await resolveEntitlements({
        env: { [KEY_ENV_VAR]: 'gt_key', [OFFLINE_ENV]: 'tok.sig' },
        hosted: { hosted: true, licensedModules: ['noSlop', 'unknown', 'toString'] },
      });

      expect(result.source).toBe('hosted');
      expect(result.notChecked).toBeNull();
      expect(result.entitlements).toBeInstanceOf(Set);
      expect([...result.entitlements]).toEqual(['no-slop']);
      expect(verifySpy).not.toHaveBeenCalled();
    });

    test('returns NOT_CHECKED_NO_KEY when hosted licensedModules contains no valid licensed modules', async () => {
      const result = await resolveEntitlements({
        hosted: { licensedModules: ['unknown'] },
      });

      expect(result.source).toBe('hosted');
      expect(result.entitlements.size).toBe(0);
      expect(result.notChecked).toBe(NOT_CHECKED_NO_KEY);
    });

    test('denies hosted runs without a tier grant even with first-party grant or env credentials', async () => {
      grantFirstParty();
      verifySpy = spyOn(licenseClient, 'verify').mockResolvedValue({
        ok: true,
        entitlements: ['no-slop'],
        source: 'offline_token',
      });

      const result = await resolveEntitlements({
        env: { [KEY_ENV_VAR]: 'gt_key', [OFFLINE_ENV]: 'tok.sig' },
        hosted: { hosted: true },
      });

      expect(result.source).toBe('none');
      expect(result.entitlements.size).toBe(0);
      expect(result.notChecked).toBe(NOT_CHECKED_NO_KEY);
      expect(result.keyReason).toBeNull();
      expect(verifySpy).not.toHaveBeenCalled();
    });

    test('uses first-party grant before checking env key or offline token', async () => {
      grantFirstParty();
      verifySpy = spyOn(licenseClient, 'verify').mockResolvedValue({
        ok: true,
        entitlements: ['no-slop'],
      });

      const result = await resolveEntitlements({
        env: { [KEY_ENV_VAR]: 'gt_key', [OFFLINE_ENV]: 'tok.sig' },
      });

      expect(result.source).toBe('first-party');
      expect(result.notChecked).toBeNull();
      expect([...result.entitlements].sort()).toEqual([...allEntitlements()].sort());
      expect(verifySpy).not.toHaveBeenCalled();
    });

    test('verifies trimmed API key and maps non-offline verdicts to source key', async () => {
      const fakeFetch = () => Promise.resolve();
      const env = { [KEY_ENV_VAR]: '  gt_live_123  ' };
      const now = 1700000000000;
      verifySpy = spyOn(licenseClient, 'verify').mockResolvedValue({
        ok: true,
        entitlements: ['no-slop'],
        source: 'api',
      });

      const result = await resolveEntitlements({
        env,
        fetch: fakeFetch,
        baseUrl: 'https://api.example.test',
        now,
      });

      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy).toHaveBeenCalledWith('gt_live_123', {
        fetch: fakeFetch,
        baseUrl: 'https://api.example.test',
        env,
        now,
      });
      expect(result.source).toBe('key');
      expect(result.notChecked).toBeNull();
      expect([...result.entitlements]).toEqual(['no-slop']);
      expect('grace' in result).toBe(false);
      expect('warning' in result).toBe(false);
    });

    test('invokes licenseClient.verify when only offline entitlement token is set and preserves offline_token source', async () => {
      const fakeFetch = () => Promise.resolve();
      const env = { [OFFLINE_ENV]: '  ed25519.payload.sig  ' };
      const now = new Date('2026-06-01T00:00:00Z');
      verifySpy = spyOn(licenseClient, 'verify').mockResolvedValue({
        ok: true,
        entitlements: ['no-slop', 'pack:security'],
        source: 'offline_token',
      });

      const result = await resolveEntitlements({
        env,
        fetch: fakeFetch,
        baseUrl: 'https://api.example.test',
        now,
      });

      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy).toHaveBeenCalledWith('', {
        fetch: fakeFetch,
        baseUrl: 'https://api.example.test',
        env,
        now,
      });
      expect(result.source).toBe('offline_token');
      expect(result.notChecked).toBeNull();
      expect([...result.entitlements]).toEqual(['no-slop', 'pack:security']);
      expect('grace' in result).toBe(false);
      expect('warning' in result).toBe(false);
    });

    test('propagates grace and warning fields when verifier grants a grace verdict', async () => {
      verifySpy = spyOn(licenseClient, 'verify').mockResolvedValue({
        ok: true,
        entitlements: ['no-slop'],
        source: 'offline_token',
        grace: true,
        warning: 'Token expires in 24h',
      });

      const withWarning = await resolveEntitlements({
        env: { [OFFLINE_ENV]: 'tok.sig' },
      });
      expect(withWarning.source).toBe('offline_token');
      expect(withWarning.grace).toBe(true);
      expect(withWarning.warning).toBe('Token expires in 24h');

      verifySpy.mockResolvedValue({
        ok: true,
        entitlements: ['no-slop'],
        grace: true,
      });

      const withoutWarning = await resolveEntitlements({
        env: { [KEY_ENV_VAR]: 'gt_key' },
      });
      expect(withoutWarning.source).toBe('key');
      expect(withoutWarning.grace).toBe(true);
      expect(withoutWarning.warning).toBeNull();
    });

    test('formats verification failure reason by stripping leading not checked prefix while preserving keyReason', async () => {
      verifySpy = spyOn(licenseClient, 'verify').mockResolvedValue({
        ok: false,
        reason: 'not checked: offline entitlement token expired',
      });

      const prefixed = await resolveEntitlements({
        env: { [OFFLINE_ENV]: 'expired.tok' },
      });
      expect(prefixed.source).toBe('none');
      expect(prefixed.entitlements.size).toBe(0);
      expect(prefixed.notChecked).toBe('No-Slop Gate: offline entitlement token expired');
      expect(prefixed.keyReason).toBe('not checked: offline entitlement token expired');

      verifySpy.mockResolvedValue({
        ok: false,
        reason: 'invalid Ed25519 signature',
      });

      const plain = await resolveEntitlements({
        env: { [OFFLINE_ENV]: 'bad.tok' },
      });
      expect(plain.source).toBe('none');
      expect(plain.entitlements.size).toBe(0);
      expect(plain.notChecked).toBe('No-Slop Gate: invalid Ed25519 signature');
      expect(plain.keyReason).toBe('invalid Ed25519 signature');
    });

    test('returns none without calling verifier when credentials are missing, blank, non-string, or config-only', async () => {
      verifySpy = spyOn(licenseClient, 'verify').mockResolvedValue({
        ok: true,
        entitlements: ['no-slop'],
      });

      const cases = [
        { env: {} },
        { env: null },
        { env: { [KEY_ENV_VAR]: '   ', [OFFLINE_ENV]: '\t\n ' } },
        { env: { [KEY_ENV_VAR]: 123, [OFFLINE_ENV]: undefined } },
        { env: {}, config: { owner: 'gatetest', licensedModules: ['noSlop'] } },
      ];

      for (const args of cases) {
        const result = await resolveEntitlements(args);
        expect(result.source).toBe('none');
        expect(result.entitlements.size).toBe(0);
        expect(result.notChecked).toBe(NOT_CHECKED_NO_KEY);
        expect(result.keyReason).toBeNull();
      }
      expect(verifySpy).not.toHaveBeenCalled();
    });
  });
});
