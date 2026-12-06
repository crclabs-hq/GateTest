'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  UNSCANNED_PUBLIC_RESPONSE,
  normalizeVisibility,
  evaluatePublicRepoRead,
  assertIndistinguishablePublicResponse,
  checkScoreRateLimit,
} = require('../src/core/repo-visibility-guard');

describe('GT-F.252 Control 1: normalizeVisibility defaults fail-closed to private', () => {
  it('normalizes missing, null, internal, unknown, conflicting, and malformed inputs to private', () => {
    const failClosedCases = [
      undefined, null, '', '   ', 'private', 'internal', 'INTERNAL', 'unknown', 'not checked',
      false, true, 0, 123, ['public'], {},
      { visibility: null }, { visibility: undefined }, { visibility: 'private' },
      { visibility: 'internal' }, { visibility: 'unknown' },
      { private: true }, { private: 'false' }, { private: 0 },
      { visibility: 'private', private: false }, { visibility: 'internal', private: false },
      { visibility: 'unknown', private: false }, { visibility: 'public', private: true },
      { visibility: 'public', private: 'true' },
    ];
    for (const input of failClosedCases) {
      assert.strictEqual(normalizeVisibility(input), 'private', `expected private for ${JSON.stringify(input)}`);
    }
  });

  it('returns public ONLY for explicit public or uncontradicted private === false', () => {
    const publicCases = [
      'public', '  PUBLIC  ', { visibility: 'public' }, { visibility: 'PUBLIC', private: false },
      { private: false }, { visibility: null, private: false }, { visibility: undefined, private: false },
    ];
    for (const input of publicCases) {
      assert.strictEqual(normalizeVisibility(input), 'public', `expected public for ${JSON.stringify(input)}`);
    }
  });
});

describe('GT-F.252 Control 2: byte-for-byte indistinguishable private vs unscanned responses', () => {
  it('answers private, internal, and legacy null-visibility repos byte-identically to unscanned', () => {
    const unscanned = evaluatePublicRepoRead({ latestScan: null, requestedRepo: 'acme/never-scanned' });
    const priv = evaluatePublicRepoRead({
      latestScan: { repo: 'acme/secret', visibility: 'private', score: 94, scannedAt: '2026-11-21T10:00:00Z' },
      requestedRepo: 'acme/secret',
    });
    const internal = evaluatePublicRepoRead({
      latestScan: { repo: 'acme/internal-svc', visibility: 'internal', score: 88, scannedAt: '2026-11-21T10:00:00Z' },
      requestedRepo: 'acme/internal-svc',
    });
    const legacyNull = evaluatePublicRepoRead({
      latestScan: { repo: 'acme/pre-0008', visibility: null, score: 77, scannedAt: '2026-11-20T10:00:00Z' },
      requestedRepo: 'acme/pre-0008',
    });

    assert.strictEqual(unscanned.allowed, false);
    assert.strictEqual(unscanned.visibility, 'unknown');
    assert.strictEqual(priv.allowed, false);
    assert.strictEqual(priv.visibility, 'private');
    assert.strictEqual(priv.publicResponse.status, 404);
    assert.strictEqual(priv.publicResponse, UNSCANNED_PUBLIC_RESPONSE);

    assert.strictEqual(assertIndistinguishablePublicResponse(priv.publicResponse, unscanned.publicResponse), true);
    assert.strictEqual(assertIndistinguishablePublicResponse(internal, unscanned), true);
    assert.strictEqual(assertIndistinguishablePublicResponse(legacyNull, unscanned), true);
    assert.doesNotMatch(priv.publicResponse.body, /94|secret|private|2026-11-21/i);
    assert.throws(() => { UNSCANNED_PUBLIC_RESPONSE.status = 200; }, TypeError);
  });

  it('rejects any status, body, header, or badge oracle drift between private and unscanned responses', () => {
    const base = UNSCANNED_PUBLIC_RESPONSE;
    assert.throws(() => assertIndistinguishablePublicResponse({ ...base, status: 403 }, base));
    assert.throws(() => assertIndistinguishablePublicResponse(
      { ...base, body: JSON.stringify({ score: null, grade: null, message: 'Repository is private' }) },
      base
    ));
    assert.throws(() => assertIndistinguishablePublicResponse(
      { ...base, headers: { ...base.headers, 'x-repo-visibility': 'private' } },
      base
    ));
    assert.throws(() => assertIndistinguishablePublicResponse(
      { ...base, badge: { ...base.badge, svg: '<svg>private</svg>' } },
      base
    ));
  });
});

describe('GT-F.252 Control 3: visibility flip, revocation marks, and latest-scan precedence', () => {
  it('refuses a repo whose older scan was public but latest scan is private identically to unscanned', () => {
    const olderPublic = { repo: 'acme/app', visibility: 'public', score: 91, scannedAt: '2026-11-20T09:00:00Z' };
    const newerPrivate = { repo: 'acme/app', visibility: 'private', score: 95, scannedAt: '2026-11-21T09:00:00Z' };
    const unscanned = evaluatePublicRepoRead({ latestScan: null, requestedRepo: 'acme/app' });

    const flippedAsc = evaluatePublicRepoRead({ scans: [olderPublic, newerPrivate], requestedRepo: 'acme/app' });
    const flippedDesc = evaluatePublicRepoRead({ scans: [newerPrivate, olderPublic], requestedRepo: 'acme/app' });
    const tiedTs = evaluatePublicRepoRead({
      scans: [olderPublic, { ...newerPrivate, scannedAt: olderPublic.scannedAt }],
      requestedRepo: 'acme/app',
    });

    for (const res of [flippedAsc, flippedDesc, tiedTs]) {
      assert.strictEqual(res.allowed, false);
      assert.strictEqual(res.visibility, 'private');
      assert.strictEqual(assertIndistinguishablePublicResponse(res, unscanned), true);
    }
  });

  it('serves a repo whose latest scan is explicitly public and rejects mismatched or revoked scans', () => {
    const olderPrivate = { repo: 'acme/oss', visibility: 'private', score: 70, scannedAt: '2026-11-20T09:00:00Z' };
    const newerPublic = { repo: 'acme/oss', visibility: 'public', score: 93, scannedAt: '2026-11-21T09:00:00Z' };

    const allowed = evaluatePublicRepoRead({ scans: [olderPrivate, newerPublic], requestedRepo: 'acme/oss' });
    assert.strictEqual(allowed.allowed, true);
    assert.strictEqual(allowed.visibility, 'public');
    assert.deepStrictEqual(allowed.scan, newerPublic);

    const revoked = evaluatePublicRepoRead({
      latestScan: { ...newerPublic, markedAt: '2026-11-21T09:00:00Z' },
      requestedRepo: 'acme/oss',
    });
    assert.strictEqual(revoked.allowed, false);
    assert.strictEqual(revoked.visibility, 'private');

    const wrongRepo = evaluatePublicRepoRead({ latestScan: newerPublic, requestedRepo: 'acme/other' });
    assert.strictEqual(wrongRepo.allowed, false);
    assert.strictEqual(wrongRepo.visibility, 'unknown');
  });
});

describe('GT-F.252 Control 4: /api/score rate-limit enforcement and fail-closed store errors', () => {
  it('allows requests up to cap, blocks past cap with retryAfterSec > 0, and resets after window', () => {
    const store = new Map();
    const t0 = 1_700_000_000_000;

    const r1 = checkScoreRateLimit({ key: 'ip:203.0.113.10', store, maxRequests: 2, windowMs: 30_000, now: t0 });
    const r2 = checkScoreRateLimit({ key: 'ip:203.0.113.10', store, maxRequests: 2, windowMs: 30_000, now: t0 + 1_000 });
    const r3 = checkScoreRateLimit({ key: 'ip:203.0.113.10', store, maxRequests: 2, windowMs: 30_000, now: t0 + 5_000 });

    assert.strictEqual(r1.allowed, true);
    assert.strictEqual(r1.status, 'passed');
    assert.strictEqual(r1.remaining, 1);
    assert.strictEqual(r1.retryAfterSec, 0);

    assert.strictEqual(r2.allowed, true);
    assert.strictEqual(r2.remaining, 0);

    assert.strictEqual(r3.allowed, false);
    assert.strictEqual(r3.status, 'blocked');
    assert.strictEqual(r3.remaining, 0);
    assert.strictEqual(r3.resetAtMs, t0 + 30_000);
    assert.strictEqual(r3.retryAfterSec, 25);

    const afterReset = checkScoreRateLimit({
      key: 'ip:203.0.113.10',
      store,
      maxRequests: 2,
      windowMs: 30_000,
      now: t0 + 30_000,
    });
    assert.strictEqual(afterReset.allowed, true);
    assert.strictEqual(afterReset.remaining, 1);
  });

  it('fails closed with not_checked when store is missing, unreadable, unwritable, or corrupt', () => {
    const t0 = 1_700_000_000_000;
    const throwingGet = { get() { throw new Error('ECONNRESET'); }, set() {} };
    const throwingSet = { get() { return undefined; }, set() { throw new Error('ENOSPC'); } };
    const corruptStore = new Map([['ip:bad', { count: 'corrupt', resetAtMs: t0 + 10_000 }]]);
    const asyncStore = { get() { return Promise.resolve({ count: 0, resetAtMs: t0 + 10_000 }); }, set() {} };

    for (const store of [null, undefined, {}, throwingGet, throwingSet, corruptStore, asyncStore]) {
      const res = checkScoreRateLimit({ key: 'ip:bad', store, maxRequests: 60, windowMs: 60_000, now: t0 });
      assert.strictEqual(res.allowed, false);
      assert.strictEqual(res.status, 'not_checked');
      assert.strictEqual(res.remaining, 0);
      assert.ok(res.retryAfterSec > 0);
    }

    const emptyKey = checkScoreRateLimit({ key: '', store: new Map(), maxRequests: 60, windowMs: 60_000, now: t0 });
    assert.strictEqual(emptyKey.allowed, false);
    assert.strictEqual(emptyKey.status, 'not_checked');
  });
});
