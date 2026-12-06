'use strict';

// A shared playground link used to carry the whole signed result: 9,499
// characters for a small public repository and 17,740 for expressjs/express
// (measured 2026-11-22). It now carries a trimmed, compressed copy under
// SHARE_TOKEN_BUDGET; old long links keep verifying until their 48 hours end.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { signShare, verifyShare, SHARE_MAX_AGE_MS, SHARE_TOKEN_BUDGET } = require('../website/app/lib/share-token');
const { trimForShare } = require('../website/app/lib/share-view');

const key = crypto.randomBytes(32);
const scannedAt = '2026-11-22T08:00:00.000Z';
const now = Date.parse(scannedAt) + 60_000;

/** A result shaped like the stream route's payload, with `nFindings` listed and `nModules` module rows. */
function bigResult({ nModules = 38, nFindings = 8, total = 68, msgLen = 180 } = {}) {
  const modules = Array.from({ length: nModules }, (_, i) => ({
    name: `module${i}`, status: i % 7 === 0 ? 'failed' : 'passed', checks: 12 + i, issues: i % 7 === 0 ? 3 : 0,
    duration: 1234.567 + i, bands: i % 7 === 0 ? { blocking: 0, held: 1, warning: 2, info: 0 } : undefined,
    details: Array.from({ length: 12 }, (_, d) => `detail line ${d} for module ${i} — padded so the old payload was large`),
  }));
  const topFindings = Array.from({ length: nFindings }, (_, i) => ({
    module: `module${i * 7}`, rule: `rule-${i}:some-long-rule-name`, band: 'warning', severity: 'warning',
    file: `src/deeply/nested/path/file-${i}.js`, line: 10 + i,
    message: `Finding ${i}: ` + 'a realistic message that explains the problem in plain words '.repeat(5).slice(0, msgLen),
  }));
  return {
    status: 'complete', repo_url: 'https://github.com/acme/app', grade: 'B', gradeColor: '#2563eb', healthScore: 84,
    totalIssues: 28, countLabel: '0 blocking · 3 errors not blocking · 25 warnings · 40 info',
    counts: { blocking: 0, held: 3, warning: 25, info: total - 28 }, duration: 9000,
    resultHeader: 'acme/app @ 0123456789ab · 2026-11-22 08:00 UTC · report id r_abc123', scopeLabel: 'Read 412 of 1,300 files from the public archive.',
    gradeSummary: 'Grade B — no blocking findings. 0 blocking · 3 errors not blocking counted; nothing here fails the gate.',
    coverage: { filesAnalysed: 412, filesInRepo: 1300, source: 'archive', truncated: false, engineMs: 9000, fetchMs: 800, wallMs: 12000, scanned: 412, total: 1300, partial: true },
    upgradeNote: 'The free suite checked 38 of 125 modules. 87 were not checked.', scannedAt, modules, topFindings, shareToken: undefined,
    viewer: { signedIn: true, canFix: true },
  };
}

const legacyToken = (result) => {
  const b64 = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const body = b64(JSON.stringify(result));
  return `${body}.${b64(crypto.createHmac('sha256', key).update(body).digest())}`;
};

/** Guarantee a tampered base64url MAC differs from the valid MAC even when the valid MAC ends in 'AA'. */
const tamperMac = (mac) => `${mac.slice(0, -2)}${mac.endsWith('AA') ? 'BB' : 'AA'}`;

describe('share link length', () => {
  it('a small and a large result both fit the budget, and the whole URL stays under 2,000 characters', () => {
    for (const r of [bigResult({ nModules: 12, nFindings: 4, total: 4 }), bigResult(), bigResult({ nModules: 60, nFindings: 8, total: 900, msgLen: 220 })]) {
      const t = signShare(r, key);
      assert.ok(t.length <= SHARE_TOKEN_BUDGET, `token ${t.length} > ${SHARE_TOKEN_BUDGET}`);
      const url = `https://gatetest.io/playground?s=${t}&ref=share`;
      assert.ok(url.length < 2000, `url ${url.length}`);
    }
  });
  it('control: the same large result signed the old way (whole JSON, uncompressed) is far over the ceiling', () => {
    assert.ok(legacyToken(bigResult()).length > 8000);
  });
  it('the trimmed copy verifies and keeps what the shared view draws', () => {
    const v = verifyShare(signShare(bigResult(), key), { key, now });
    assert.equal(v.result.grade, 'B');
    assert.equal(v.result.repo_url, 'https://github.com/acme/app');
    assert.ok(v.result.topFindings.length >= 3 && v.result.topFindings[0].file);
    assert.equal(v.result.viewer, undefined, 'viewer state is never signed');
    assert.ok(v.result.modules.every((m) => m.details === undefined));
  });
  it('says what it left out: findings shown of the counted total, and collapsed clean modules', () => {
    const { result } = verifyShare(signShare(bigResult({ nModules: 60, total: 900, msgLen: 220 }), key), { key, now });
    assert.equal(result.shareTrim.findingsTotal, 900);
    assert.ok(result.shareTrim.findingsShown < 900);
    assert.ok(result.shareTrim.modulesCollapsed > 0);
  });
  it('a result that already fits is not marked trimmed', () => {
    const t = trimForShare({ grade: 'A', topFindings: [{ message: 'x' }], totalIssues: 1 });
    assert.equal(t.shareTrim, undefined);
  });
});

describe('share link verification is unchanged', () => {
  it('a tampered compressed token does not verify', () => {
    const t = signShare(bigResult(), key);
    const [body, mac] = t.split('.');
    const flipped = body.slice(0, 20) + (body[20] === 'A' ? 'B' : 'A') + body.slice(21);
    const tamperedMac = tamperMac(mac);
    assert.notEqual(tamperedMac, mac);
    assert.equal(verifyShare(`${flipped}.${mac}`, { key, now }).error, 'invalid');
    assert.equal(verifyShare(`${body}.${tamperedMac}`, { key, now }).error, 'invalid');
  });
  it('control: tampering a valid token whose HMAC genuinely ends in AA still rejects', () => {
    const payload = { grade: 'A', scannedAt, topFindings: [{ message: 'x' }], totalIssues: 1 };
    const [sampleBody] = signShare(payload, Buffer.alloc(32)).split('.');
    let aaKey = null;
    for (let i = 0; i < 20000; i += 1) {
      const candidate = crypto.createHash('sha256').update(`aa-suffix-${i}`).digest();
      const candidateMac = crypto.createHmac('sha256', candidate).update(sampleBody).digest('base64url');
      if (candidateMac.endsWith('AA')) { aaKey = candidate; break; }
    }
    assert.ok(aaKey, 'expected to derive a deterministic key whose HMAC ends in AA');
    const validToken = signShare(payload, aaKey);
    const [body, mac] = validToken.split('.');
    assert.ok(mac.endsWith('AA'), `expected MAC ending in AA, got ${mac}`);
    assert.ok(verifyShare(validToken, { key: aaKey, now }).result, 'valid AA-ending token must verify');
    const tamperedMac = tamperMac(mac);
    assert.notEqual(tamperedMac, mac);
    assert.equal(verifyShare(`${body}.${tamperedMac}`, { key: aaKey, now }).error, 'invalid');
  });
  it('a correctly signed body that is not a compressed result is invalid, not a crash', () => {
    const b64 = (b) => Buffer.from(b).toString('base64url');
    const body = 'z' + b64('not deflate data');
    const t = `${body}.${b64(crypto.createHmac('sha256', key).update(body).digest())}`;
    assert.equal(verifyShare(t, { key, now }).error, 'invalid');
  });
  it('expires after 48 hours as before', () => {
    const t = signShare(bigResult(), key);
    assert.ok(verifyShare(t, { key, now: Date.parse(scannedAt) + SHARE_MAX_AGE_MS - 1000 }).result);
    assert.equal(verifyShare(t, { key, now: Date.parse(scannedAt) + SHARE_MAX_AGE_MS + 1 }).error, 'expired');
  });
  it('an old long link (whole JSON, signed before this change) still verifies until it expires', () => {
    const old = bigResult();
    const t = legacyToken(old);
    assert.ok(t.length > 8000);
    const v = verifyShare(t, { key, now });
    assert.equal(v.result.modules.length, 38);
    assert.equal(v.result.modules[0].details.length, 12);
    assert.equal(verifyShare(t, { key, now: Date.parse(scannedAt) + SHARE_MAX_AGE_MS + 1 }).error, 'expired');
  });
  it('a zip bomb inside a validly signed body is refused, not inflated', () => {
    const zlib = require('zlib');
    const body = 'z' + zlib.deflateRawSync(Buffer.alloc(8 * 1024 * 1024, 0x20)).toString('base64url');
    const t = `${body}.${Buffer.from(crypto.createHmac('sha256', key).update(body).digest()).toString('base64url')}`;
    assert.equal(verifyShare(t, { key, now }).error, 'invalid');
  });
});
