'use strict';

// Control-pair tests for [GT-3.4]: per-session admin token verification,
// fail-closed same-origin mutation guard, and private admin response headers.

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const crypto = require('crypto');

const {
  DEFAULT_SESSION_TTL_MS,
  issuePerSessionAdminToken,
  verifyPerSessionAdminToken,
  verifySameOriginMutation,
  buildAdminPrivateHeaders,
} = require('../src/core/admin-session-hardening');

const ORIGIN = 'https://admin.example.com';
const T0 = 1760000000000;

describe('[GT-3.4] per-session admin token issuance and verification', () => {
  it('POSITIVE CONTROL: issues unique 32-byte per-session tokens storing only lowercase SHA-256 hash', () => {
    const first = issuePerSessionAdminToken({ sessionId: 'sess-1', adminId: 'owner', issuedAt: T0 });
    const second = issuePerSessionAdminToken({ sessionId: 'sess-2', adminId: 'owner', issuedAt: T0 });

    assert.notEqual(first.rawToken, second.rawToken, 'sessions must never share a static token');
    assert.notEqual(first.sessionRecord.tokenHash, second.sessionRecord.tokenHash);
    assert.equal(Buffer.from(first.rawToken, 'base64url').length, 32);
    assert.match(first.sessionRecord.tokenHash, /^[0-9a-f]{64}$/);
    assert.equal(
      first.sessionRecord.tokenHash,
      crypto.createHash('sha256').update(first.rawToken, 'utf8').digest('hex'),
    );
    assert.equal(Object.prototype.hasOwnProperty.call(first.sessionRecord, 'rawToken'), false);
    assert.equal(first.sessionRecord.expiresAt, T0 + DEFAULT_SESSION_TTL_MS);
    assert.equal(first.sessionRecord.revoked, false);
  });

  it('POSITIVE CONTROL: verifies active token up to exact expiry boundary', () => {
    const { rawToken, sessionRecord } = issuePerSessionAdminToken({
      sessionId: 'sess-ok',
      adminId: 'owner',
      issuedAt: T0,
      ttlMs: 60000,
    });
    const atMid = verifyPerSessionAdminToken({ rawToken, sessionRecord, now: T0 + 30000 });
    const atEdge = verifyPerSessionAdminToken({ rawToken, sessionRecord, now: T0 + 60000 });

    assert.deepEqual(atMid, {
      ok: true,
      status: 'PASSED',
      reason: 'valid_session_token',
      sessionId: 'sess-ok',
      adminId: 'owner',
    });
    assert.equal(atEdge.ok, true);
    assert.equal(atEdge.status, 'PASSED');
  });

  it('NEGATIVE CONTROLS: blocks wrong token, cross-session token, revoked, expired, missing record, and empty token', () => {
    const a = issuePerSessionAdminToken({ sessionId: 'sess-a', adminId: 'owner', issuedAt: T0, ttlMs: 10000 });
    const b = issuePerSessionAdminToken({ sessionId: 'sess-b', adminId: 'owner', issuedAt: T0, ttlMs: 10000 });

    const cross = verifyPerSessionAdminToken({ rawToken: b.rawToken, sessionRecord: a.sessionRecord, now: T0 + 100 });
    assert.deepEqual(cross, { ok: false, status: 'BLOCKED', reason: 'token_mismatch' });

    const wrong = verifyPerSessionAdminToken({ rawToken: `${a.rawToken}x`, sessionRecord: a.sessionRecord, now: T0 + 100 });
    assert.deepEqual(wrong, { ok: false, status: 'BLOCKED', reason: 'token_mismatch' });

    const revoked = verifyPerSessionAdminToken({
      rawToken: a.rawToken,
      sessionRecord: { ...a.sessionRecord, revoked: true },
      now: T0 + 100,
    });
    assert.deepEqual(revoked, { ok: false, status: 'BLOCKED', reason: 'session_revoked' });

    const expired = verifyPerSessionAdminToken({ rawToken: a.rawToken, sessionRecord: a.sessionRecord, now: T0 + 10001 });
    assert.deepEqual(expired, { ok: false, status: 'BLOCKED', reason: 'session_expired' });

    const missingRec = verifyPerSessionAdminToken({ rawToken: a.rawToken, sessionRecord: null, now: T0 + 100 });
    assert.deepEqual(missingRec, { ok: false, status: 'BLOCKED', reason: 'missing_session_record' });

    const missingTok = verifyPerSessionAdminToken({ rawToken: '   ', sessionRecord: a.sessionRecord, now: T0 + 100 });
    assert.deepEqual(missingTok, { ok: false, status: 'BLOCKED', reason: 'missing_token' });
  });

  it('HONESTY CONTROLS: returns NOT CHECKED on unreadable clock or malformed schema', () => {
    const { rawToken, sessionRecord } = issuePerSessionAdminToken({ sessionId: 'sess-h', adminId: 'owner', issuedAt: T0 });

    for (const badNow of [null, undefined, Number.NaN, -1, 'not-a-clock']) {
      const res = verifyPerSessionAdminToken({ rawToken, sessionRecord, now: badNow });
      assert.deepEqual(res, { ok: false, status: 'NOT CHECKED', reason: 'clock_unavailable' });
    }

    const malformedRecords = [
      { ...sessionRecord, sessionId: '' },
      { ...sessionRecord, tokenHash: sessionRecord.tokenHash.toUpperCase() },
      { ...sessionRecord, tokenHash: 'short' },
      { ...sessionRecord, revoked: 'false' },
      { ...sessionRecord, expiresAt: Number.NaN },
      { ...sessionRecord, issuedAt: sessionRecord.expiresAt + 1 },
      [],
    ];
    for (const badRec of malformedRecords) {
      const res = verifyPerSessionAdminToken({ rawToken, sessionRecord: badRec, now: T0 + 10 });
      assert.deepEqual(res, { ok: false, status: 'NOT CHECKED', reason: 'malformed_session_record' });
    }

    assert.throws(() => issuePerSessionAdminToken({ sessionId: '', adminId: 'owner' }), TypeError);
    assert.throws(() => issuePerSessionAdminToken({ sessionId: 's', adminId: 'owner', ttlMs: 0 }), TypeError);
  });
});

describe('[GT-3.4] fail-closed same-origin mutation guard', () => {
  it('POSITIVE CONTROL: allows safe read-only methods without Origin or Referer', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      const res = verifySameOriginMutation({ method, headers: {}, expectedOrigin: ORIGIN });
      assert.deepEqual(res, { ok: true, status: 'PASSED', reason: 'safe_method' });
    }
  });

  it('POSITIVE CONTROL: allows same-origin mutating requests via Origin or Referer fallback', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const byOrigin = verifySameOriginMutation({
        method,
        headers: { Origin: `${ORIGIN}:443`, 'Sec-Fetch-Site': 'same-origin' },
        expectedOrigin: ORIGIN,
      });
      assert.deepEqual(byOrigin, { ok: true, status: 'PASSED', reason: 'origin_matched', verifiedOrigin: ORIGIN });
    }

    const byReferer = verifySameOriginMutation({
      method: 'POST',
      headers: new Map([['referer', `${ORIGIN}/admin/secrets?tab=keys`]]),
      expectedOrigin: ORIGIN,
    });
    assert.deepEqual(byReferer, { ok: true, status: 'PASSED', reason: 'referer_origin_matched', verifiedOrigin: ORIGIN });
  });

  it('NEGATIVE CONTROLS: blocks cross-site metadata, null origin, missing headers, and scheme/host/port mismatches', () => {
    const blockedCases = [
      [{ Origin: ORIGIN, 'Sec-Fetch-Site': 'cross-site' }, 'cross_site_fetch_metadata'],
      [{ Origin: 'null', Referer: `${ORIGIN}/admin` }, 'null_origin'],
      [{}, 'missing_origin_and_referer'],
      [{ Origin: 'http://admin.example.com' }, 'origin_mismatch'],
      [{ Origin: 'https://evil.example.com' }, 'origin_mismatch'],
      [{ Origin: 'https://admin.example.com.evil.com' }, 'origin_mismatch'],
      [{ Origin: 'https://admin.example.com:8443' }, 'origin_mismatch'],
      [{ Referer: 'https://evil.example.com/admin' }, 'referer_origin_mismatch'],
      [{ Origin: [ORIGIN, 'https://evil.example.com'] }, 'invalid_origin_header'],
    ];

    for (const [headers, expectedReason] of blockedCases) {
      const res = verifySameOriginMutation({ method: 'POST', headers, expectedOrigin: ORIGIN });
      assert.deepEqual(res, { ok: false, status: 'BLOCKED', reason: expectedReason });
    }
  });

  it('HONESTY CONTROLS: returns NOT CHECKED when expectedOrigin or request metadata is invalid', () => {
    for (const badOrigin of ['', null, undefined, 'not-a-url', 'javascript:alert(1)', `${ORIGIN}/admin`]) {
      const res = verifySameOriginMutation({ method: 'POST', headers: { Origin: ORIGIN }, expectedOrigin: badOrigin });
      assert.deepEqual(res, { ok: false, status: 'NOT CHECKED', reason: 'invalid_expected_origin' });
    }
    assert.deepEqual(
      verifySameOriginMutation({ method: '', headers: { Origin: ORIGIN }, expectedOrigin: ORIGIN }),
      { ok: false, status: 'NOT CHECKED', reason: 'missing_method' },
    );
    assert.deepEqual(
      verifySameOriginMutation({ method: 'DELETE', headers: null, expectedOrigin: ORIGIN }),
      { ok: false, status: 'NOT CHECKED', reason: 'invalid_headers' },
    );
  });
});

describe('[GT-3.4] canonical admin private response headers', () => {
  it('returns the exact hardened header set as an isolated defensive copy', () => {
    const first = buildAdminPrivateHeaders();
    assert.deepEqual(first, {
      'Cache-Control': 'private, no-store',
      Pragma: 'no-cache',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    first['Cache-Control'] = 'public';
    assert.equal(buildAdminPrivateHeaders()['Cache-Control'], 'private, no-store');
  });
});
