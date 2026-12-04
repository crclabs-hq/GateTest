'use strict';

/**
 * GT-D.8 (Decision D-AN) control-pair tests for public-grade-page-guard.js:
 * on-demand eligibility, private-repo fail-closed indistinguishable 404,
 * owner opt-out, three-state honesty, strict route parsing, and headers.
 */

const { describe, it } = require('node:test');
const assert = require('assert');

const {
  evaluatePublicGradeEligibility,
  parsePublicGradeRoute,
  buildPublicGradeHeaders,
} = require('../src/core/public-grade-page-guard');

const BASE_REPO = {
  kind: 'repo',
  target: 'acme/widget',
  visibility: 'public',
  explicitlyRequested: true,
  optedOut: false,
  scanStatus: 'PASSED',
  unparsedFiles: 0,
};

describe('GT-D.8 evaluatePublicGradeEligibility (Decision D-AN)', () => {
  it('allows explicitly requested public repo and site scans with clean coverage', () => {
    const repoRes = evaluatePublicGradeEligibility(BASE_REPO);
    assert.strictEqual(repoRes.eligible, true);
    assert.strictEqual(repoRes.httpStatus, 200);
    assert.strictEqual(repoRes.badgeState, 'PASSED');
    assert.strictEqual(repoRes.displayGrade, 'PASSED');
    assert.strictEqual(repoRes.canShowPassingGrade, true);
    assert.strictEqual(repoRes.canonicalPath, '/r/acme/widget');

    const siteRes = evaluatePublicGradeEligibility({
      ...BASE_REPO,
      kind: 'site',
      target: 'Docs.Example.COM',
    });
    assert.strictEqual(siteRes.eligible, true);
    assert.strictEqual(siteRes.canonicalPath, '/site/docs.example.com');
    assert.strictEqual(siteRes.badgeState, 'PASSED');
  });

  it('blocks unsolicited scans unless explicitlyRequested === true', () => {
    for (const val of [false, undefined, null, 'true', 1]) {
      const res = evaluatePublicGradeEligibility({ ...BASE_REPO, explicitlyRequested: val });
      assert.strictEqual(res.eligible, false);
      assert.strictEqual(res.httpStatus, 404);
      assert.strictEqual(res.code, 'not_found');
    }
  });

  it('fails closed with an indistinguishable 404 for private, internal, unknown, opted-out, and invalid inputs', () => {
    const privateRes = evaluatePublicGradeEligibility({ ...BASE_REPO, visibility: 'private' });
    const internalRes = evaluatePublicGradeEligibility({ ...BASE_REPO, visibility: 'internal' });
    const unknownRes = evaluatePublicGradeEligibility({ ...BASE_REPO, visibility: 'unknown' });
    const missingVisRes = evaluatePublicGradeEligibility({ ...BASE_REPO, visibility: undefined });
    const unrequestedRes = evaluatePublicGradeEligibility({ ...BASE_REPO, explicitlyRequested: false });
    const optedOutRes = evaluatePublicGradeEligibility({ ...BASE_REPO, optedOut: true });
    const badTargetRes = evaluatePublicGradeEligibility({ ...BASE_REPO, target: '../secret/repo' });
    const nullInputRes = evaluatePublicGradeEligibility(null);

    assert.strictEqual(privateRes.eligible, false);
    assert.strictEqual(privateRes.httpStatus, 404);
    assert.strictEqual(privateRes.code, 'not_found');

    for (const other of [internalRes, unknownRes, missingVisRes, unrequestedRes, optedOutRes, badTargetRes, nullInputRes]) {
      assert.deepStrictEqual(other, privateRes);
    }
  });

  it('enforces three-state honesty when unparsedFiles > 0 or scanStatus is NOT CHECKED / BLOCKED / invalid', () => {
    const unparsedRes = evaluatePublicGradeEligibility({ ...BASE_REPO, scanStatus: 'PASSED', unparsedFiles: 3 });
    assert.strictEqual(unparsedRes.eligible, true);
    assert.strictEqual(unparsedRes.httpStatus, 200);
    assert.strictEqual(unparsedRes.badgeState, 'NOT CHECKED');
    assert.strictEqual(unparsedRes.displayGrade, 'NOT CHECKED');
    assert.strictEqual(unparsedRes.canShowPassingGrade, false);
    assert.strictEqual(unparsedRes.coverageDisclosed, true);
    assert.strictEqual(unparsedRes.unparsedFiles, 3);
    assert.match(unparsedRes.disclosure, /3 file\(s\).*NOT CHECKED/);

    const notCheckedRes = evaluatePublicGradeEligibility({ ...BASE_REPO, scanStatus: 'NOT CHECKED', unparsedFiles: 0 });
    assert.strictEqual(notCheckedRes.badgeState, 'NOT CHECKED');
    assert.strictEqual(notCheckedRes.canShowPassingGrade, false);

    const blockedRes = evaluatePublicGradeEligibility({ ...BASE_REPO, scanStatus: 'BLOCKED', unparsedFiles: 0 });
    assert.strictEqual(blockedRes.badgeState, 'BLOCKED');
    assert.strictEqual(blockedRes.canShowPassingGrade, false);

    const blockedWithUnparsed = evaluatePublicGradeEligibility({ ...BASE_REPO, scanStatus: 'BLOCKED', unparsedFiles: 2 });
    assert.strictEqual(blockedWithUnparsed.badgeState, 'NOT CHECKED');
    assert.strictEqual(blockedWithUnparsed.canShowPassingGrade, false);

    for (const badCount of [-1, NaN, 1.5, '0']) {
      const res = evaluatePublicGradeEligibility({ ...BASE_REPO, unparsedFiles: badCount });
      assert.strictEqual(res.badgeState, 'NOT CHECKED');
      assert.strictEqual(res.canShowPassingGrade, false);
    }

    const fakeGradeRes = evaluatePublicGradeEligibility({ ...BASE_REPO, scanStatus: 'A' });
    assert.strictEqual(fakeGradeRes.badgeState, 'NOT CHECKED');
    assert.strictEqual(fakeGradeRes.canShowPassingGrade, false);
  });
});

describe('GT-D.8 parsePublicGradeRoute', () => {
  it('parses valid /r/<owner>/<repo> and /site/<domain> routes canonically', () => {
    const repo = parsePublicGradeRoute('/r/vercel/next.js');
    assert.deepStrictEqual(repo, {
      ok: true,
      httpStatus: 200,
      kind: 'repo',
      owner: 'vercel',
      repo: 'next.js',
      target: 'vercel/next.js',
      canonicalPath: '/r/vercel/next.js',
    });

    const site = parsePublicGradeRoute('/site/Sub.Example.ORG');
    assert.deepStrictEqual(site, {
      ok: true,
      httpStatus: 200,
      kind: 'site',
      domain: 'sub.example.org',
      target: 'sub.example.org',
      canonicalPath: '/site/sub.example.org',
    });
  });

  it('rejects path traversal, control chars, IPs, loopback/internal TLDs, and malformed slugs', () => {
    const rejected = [
      '', '/', null, 123, '/unknown/a/b', '/r/', '/r/onlyowner', '/r/a/b/c',
      '/r/../etc/passwd', '/r/owner/..', '/r/owner/a..b', '/r/owner/%2e%2e',
      '/r/.hidden/repo', '/r/owner/trailing.', '/r/owner/repo\x00', '/r/owner/repo\r\n',
      '/r/owner/repo?q=1', '/r/owner/repo#hash', '/r/owner\\repo', '/r/owner/bad slug',
      '/site/', '/site/127.0.0.1', '/site/169.254.169.254', '/site/::1', '/site/[::1]',
      '/site/localhost', '/site/api.localhost', '/site/printer.local',
      '/site/metadata.google.internal', '/site/router.lan', '/site/box.home.arpa',
      '/site/intranet', '/site/example.com.', '/site/example.com:443', '/site/a..b.com',
    ];
    for (const candidate of rejected) {
      const res = parsePublicGradeRoute(candidate);
      assert.deepStrictEqual(res, { ok: false, httpStatus: 404, code: 'not_found' }, `expected 404 for ${String(candidate)}`);
    }
  });
});

describe('GT-D.8 buildPublicGradeHeaders', () => {
  it('sets safe public caching and indexable robots tag only when eligible and public', () => {
    const headers = buildPublicGradeHeaders({ eligible: true, visibility: 'public' });
    assert.match(headers['Cache-Control'], /^public, max-age=\d+/);
    assert.strictEqual(headers['X-Robots-Tag'], 'index, follow');
    assert.strictEqual(headers['X-Content-Type-Options'], 'nosniff');
  });

  it('fails closed to private, no-store and noindex, nofollow for ineligible or non-public responses', () => {
    const cases = [
      { eligible: false, visibility: 'public' },
      { eligible: false, visibility: 'private' },
      { eligible: true, visibility: 'private' },
      { eligible: true, visibility: 'internal' },
      { eligible: true, visibility: undefined },
      {},
      null,
    ];
    for (const input of cases) {
      const headers = buildPublicGradeHeaders(input);
      assert.strictEqual(headers['Cache-Control'], 'private, no-store');
      assert.strictEqual(headers['X-Robots-Tag'], 'noindex, nofollow');
      assert.strictEqual(headers['X-Content-Type-Options'], 'nosniff');
      assert.strictEqual(headers['Referrer-Policy'], 'no-referrer');
    }
  });
});
