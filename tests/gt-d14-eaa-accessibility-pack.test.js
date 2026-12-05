'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const AccessibilityModule = require('../src/modules/accessibility');
const {
  WCAG_PRINCIPLES, CONFORMANCE_LABELS,
  buildEaaAccessibilityEvidencePack, verifyEaaEvidencePack, renderAccessibilityStatementDraft,
} = require('../src/core/eaa-accessibility-pack');

const EVAL_AT = '2026-12-04T12:00:00.000Z';
const ALL_PASSED = [
  { id: 'a11y:img-alt', criterion: '1.1.1', message: 'All images have alt text' },
  { id: 'focus-outline', criterion: '2.4.7', message: 'Focus indicators visible' },
  { id: 'html-lang', criterion: '3.1.1', message: 'Document language declared' },
  { id: 'aria-valid', criterion: '4.1.2', message: 'ARIA roles and states valid' },
];
const makeEd25519Pair = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('GT-D.14: buildEaaAccessibilityEvidencePack — three-state honesty & WCAG mapping', () => {
  it('emits conformant / PASSED only when all required checks pass with 0 failures and 0 unparsed files', () => {
    const pack = buildEaaAccessibilityEvidencePack({
      serviceName: 'Portal Web App', targetUrl: 'https://portal.example.org', evaluatedAt: EVAL_AT,
      scanResult: { passedChecks: ALL_PASSED, failedChecks: [], notCheckedChecks: [], unparsedFiles: 0 },
    });
    assert.equal(pack.status, 'PASSED');
    assert.equal(pack.conformanceStatus, 'conformant');
    assert.deepEqual(Object.keys(pack.principles), WCAG_PRINCIPLES);
    for (const p of WCAG_PRINCIPLES) assert.deepEqual([pack.principles[p].status, pack.principles[p].passedCount], ['PASSED', 1]);
    assert.equal(pack.summary.unparsedFiles, 0);
    assert.match(pack.integrity.contentDigest, /^[0-9a-f]{64}$/);
  });

  it('emits non_conformant / BLOCKED whenever ANY check fails, even if other principles pass', () => {
    const pack = buildEaaAccessibilityEvidencePack({
      serviceName: 'Checkout Service', targetUrl: 'https://shop.example.org', evaluatedAt: EVAL_AT,
      scanResult: {
        passedChecks: ALL_PASSED.slice(1),
        failedChecks: [{ id: 'a11y:img-alt:hero', file: 'src/hero.html', line: 12, message: 'Missing alt attribute' }],
        notCheckedChecks: [], unparsedFiles: 0,
      },
    });
    assert.equal(pack.status, 'BLOCKED');
    assert.equal(pack.conformanceStatus, 'non_conformant');
    assert.equal(pack.principles.Perceivable.status, 'BLOCKED');
    assert.equal(pack.failedChecks[0].criterion, '1.1.1');
  });

  it('emits partial_not_checked / NOT CHECKED on any required notChecked check, unparsedFiles > 0, or 0 checks', () => {
    const withUnchecked = buildEaaAccessibilityEvidencePack({
      serviceName: 'Docs Portal', evaluatedAt: EVAL_AT,
      scanResult: { passedChecks: ALL_PASSED, failedChecks: [], notCheckedChecks: [{ id: 'contrast-live', message: 'Offline scan skipped live contrast' }], unparsedFiles: 0 },
    });
    assert.deepEqual([withUnchecked.status, withUnchecked.conformanceStatus, withUnchecked.principles.Perceivable.status], ['NOT CHECKED', 'partial_not_checked', 'NOT CHECKED']);

    const withUnparsedList = buildEaaAccessibilityEvidencePack({
      serviceName: 'Docs Portal', evaluatedAt: EVAL_AT,
      scanResult: { passedChecks: ALL_PASSED, failedChecks: [], notCheckedChecks: [], unparsedFiles: ['src/broken.jsx'] },
    });
    assert.deepEqual([withUnparsedList.status, withUnparsedList.conformanceStatus, withUnparsedList.summary.unparsedFiles], ['NOT CHECKED', 'partial_not_checked', 1]);

    const withUnparsedNum = buildEaaAccessibilityEvidencePack({ serviceName: 'Docs Portal', evaluatedAt: EVAL_AT, scanResult: { passedChecks: ALL_PASSED, unparsedFiles: 2 } });
    assert.deepEqual([withUnparsedNum.status, withUnparsedNum.conformanceStatus], ['NOT CHECKED', 'partial_not_checked']);

    const emptyScan = buildEaaAccessibilityEvidencePack({ serviceName: 'Empty App', scanResult: {} });
    assert.deepEqual([emptyScan.status, emptyScan.conformanceStatus], ['NOT CHECKED', 'partial_not_checked']);
  });

  it('allows conformant / PASSED when only non-required optional checks are unchecked while still recording them', () => {
    const pack = buildEaaAccessibilityEvidencePack({
      serviceName: 'Banking App', evaluatedAt: EVAL_AT,
      wcagChecks: [
        ...ALL_PASSED.map((c) => ({ ...c, status: 'passed' })),
        { id: 'reduced-motion-js', criterion: '2.3.3', status: 'not_checked', required: false, message: 'AAA advisory skipped' },
      ],
    });
    assert.deepEqual([pack.status, pack.conformanceStatus, pack.notCheckedChecks.length, pack.summary.requiredNotChecked], ['PASSED', 'conformant', 1, 0]);
  });

  it('produces deterministic SHA-256 digests independent of check ordering and rejects invalid inputs', () => {
    const base = { serviceName: 'Order Test', targetUrl: 'https://a.example', evaluatedAt: EVAL_AT };
    const p1 = buildEaaAccessibilityEvidencePack({ ...base, scanResult: { passedChecks: ALL_PASSED } });
    const p2 = buildEaaAccessibilityEvidencePack({ ...base, scanResult: { passedChecks: [...ALL_PASSED].reverse() } });
    assert.equal(p1.integrity.contentDigest, p2.integrity.contentDigest);
    assert.throws(() => buildEaaAccessibilityEvidencePack({ serviceName: '' }), TypeError);
    assert.throws(() => buildEaaAccessibilityEvidencePack({ serviceName: 'X', scanResult: { unparsedFiles: -1 } }), TypeError);
  });
});

describe('GT-D.14: Ed25519 signing, verification & tamper resistance', () => {
  it('signs and verifies via Ed25519, and rejects tampering, wrong key, or missing key fail-closed', () => {
    const { publicKey, privateKey } = makeEd25519Pair();
    const other = makeEd25519Pair();
    const pack = buildEaaAccessibilityEvidencePack({
      serviceName: 'Signed Portal', targetUrl: 'https://signed.example.org', evaluatedAt: EVAL_AT,
      scanResult: { passedChecks: ALL_PASSED, unparsedFiles: 0 },
      signingPrivateKeyPem: privateKey, keyId: 'eaa-key-2026',
    });
    assert.deepEqual(verifyEaaEvidencePack(pack, publicKey), {
      valid: true, digestValid: true, signatureValid: true, keyId: 'eaa-key-2026', reason: null,
    });
    const tampered = { ...pack, conformanceStatus: 'non_conformant' };
    assert.deepEqual([verifyEaaEvidencePack(tampered, publicKey).valid, verifyEaaEvidencePack(tampered, publicKey).digestValid], [false, false]);
    assert.deepEqual([verifyEaaEvidencePack(pack, other.publicKey).valid, verifyEaaEvidencePack(pack, other.publicKey).signatureValid], [false, false]);
    assert.equal(verifyEaaEvidencePack(pack).valid, false);

    const unsigned = buildEaaAccessibilityEvidencePack({ serviceName: 'Unsigned', evaluatedAt: EVAL_AT, scanResult: { passedChecks: ALL_PASSED } });
    assert.deepEqual(verifyEaaEvidencePack(unsigned), { valid: true, digestValid: true, signatureValid: null, keyId: null, reason: null });
    assert.equal(verifyEaaEvidencePack(unsigned, publicKey).valid, false);
  });
});

describe('GT-D.14: renderAccessibilityStatementDraft & real AccessibilityModule integration', () => {
  it('renders honest vendor-neutral draft statements for all three conformance states without hiding gaps', () => {
    const clean = buildEaaAccessibilityEvidencePack({ serviceName: 'Clean Portal', targetUrl: 'https://clean.example', evaluatedAt: EVAL_AT, scanResult: { passedChecks: ALL_PASSED } });
    const mdClean = renderAccessibilityStatementDraft(clean);
    assert.match(mdClean, /DRAFT — LEGAL & HUMAN REVIEW REQUIRED/);
    assert.ok(mdClean.includes(CONFORMANCE_LABELS.conformant) && mdClean.includes(EVAL_AT));

    const partial = buildEaaAccessibilityEvidencePack({
      serviceName: 'Partial Portal', evaluatedAt: EVAL_AT,
      scanResult: { passedChecks: ALL_PASSED, notCheckedChecks: [{ id: 'contrast-live', message: 'Live browser skipped' }], unparsedFiles: ['src/bad.jsx'] },
    });
    const mdPartial = renderAccessibilityStatementDraft(partial);
    assert.ok(mdPartial.includes(CONFORMANCE_LABELS.partial_not_checked));
    assert.match(mdPartial, /contrast-live/);
    assert.match(mdPartial, /Unparsed files \(1\)/);
    assert.match(mdPartial, /src\/bad\.jsx/);

    const blocked = buildEaaAccessibilityEvidencePack({
      serviceName: 'Broken Portal', evaluatedAt: EVAL_AT,
      scanResult: { passedChecks: [], failedChecks: [{ id: 'img-alt', file: 'index.html', line: 5, message: 'Missing alt text' }] },
    });
    const mdBlocked = renderAccessibilityStatementDraft(blocked);
    assert.ok(mdBlocked.includes(CONFORMANCE_LABELS.non_conformant));
    assert.match(mdBlocked, /Missing alt text/);
    assert.match(mdBlocked, /index\.html:5/);
    assert.doesNotMatch(mdBlocked, /\bcompliant\b/i);
  });

  it('integrates real AccessibilityModule output: broken HTML blocks while clean offline HTML records unchecked live checks honestly', async () => {
    const runHtml = async (html) => {
      const dir = makeTempDir('gt-d14-a11y-');
      fs.writeFileSync(path.join(dir, 'index.html'), html);
      const checks = [];
      await new AccessibilityModule().run({ checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: dir });
      return {
        passedChecks: checks.filter((c) => c.passed && !/skipped|No URL/i.test(String(c.message || ''))),
        failedChecks: checks.filter((c) => !c.passed && !c.notChecked),
        notCheckedChecks: checks.filter((c) => c.notChecked || (c.passed && /skipped|No URL/i.test(String(c.message || '')))),
        unparsedFiles: 0,
      };
    };
    const badScan = await runHtml('<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1><img src="x.png"></main></body></html>');
    const badPack = buildEaaAccessibilityEvidencePack({ serviceName: 'Real Bad', evaluatedAt: EVAL_AT, scanResult: badScan });
    assert.deepEqual([badPack.status, badPack.conformanceStatus], ['BLOCKED', 'non_conformant']);
    assert.ok(badPack.failedChecks.some((c) => c.criterion === '1.1.1'));

    const goodScan = await runHtml('<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1><img src="x.png" alt="Logo"></main></body></html>');
    const goodPack = buildEaaAccessibilityEvidencePack({ serviceName: 'Real Good Offline', evaluatedAt: EVAL_AT, scanResult: goodScan });
    assert.deepEqual([goodPack.failedChecks.length, goodPack.status, goodPack.conformanceStatus], [0, 'NOT CHECKED', 'partial_not_checked']);
  });
});
