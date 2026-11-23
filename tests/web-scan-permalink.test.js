'use strict';

/**
 * Issue #648 item 3 — permalink + restore for /web (and /wp, which shares
 * <UrlScanFlow>). Reuses the exact `?s=` client-side share encoding #647
 * already shipped for the free-scan playground (see
 * tests/free-scan-result-view.test.js for the twin assertions on that
 * page) rather than inventing a second permalink mechanism.
 *
 * UrlScanFlow.tsx is a client component with no pure exported functions to
 * unit-test directly, so these are source-text contracts — the same shape
 * used by the existing free-scan-result-view.test.js / web-scan-auth.test.js
 * / web-runtime-gate.test.js for the sibling components in this family.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FLOW = path.join(ROOT, 'website', 'app', 'components', 'UrlScanFlow.tsx');
const src = fs.readFileSync(FLOW, 'utf8');
// Issue #768 item 2: the `?s=` encoding moved out of UrlScanFlow.tsx into ONE
// shared definition that POST /api/web/scan imports too (its `reportUrl`).
const shareSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'lib', 'web-scan-share.js'), 'utf8');

describe('UrlScanFlow — the ?s= link is the server-signed result (2026-11-22; was unsigned base64)', () => {
  const clientShare = fs.readFileSync(path.join(ROOT, 'website', 'app', 'components', 'url-scan-flow-share.ts'), 'utf8');

  it('the server half signs with the playground signer (one definition) and keeps the 48 h window', () => {
    assert.match(shareSrc, /require\('\.\/share-token'\)/);
    assert.match(shareSrc, /SHARE_EXPIRY_MS = SHARE_MAX_AGE_MS/);
    assert.doesNotMatch(shareSrc, /btoa\(|atob\(/, 'no unsigned base64 encoding is left');
  });

  it('the flow never decodes the link itself: it asks the server to verify (restoreShared)', () => {
    assert.match(src, /restoreShared\(shared, suite\)/);
    assert.doesNotMatch(src, /decodeShareData|encodeShareData|atob\(|JSON\.parse\(decodeURIComponent/);
    assert.match(clientShare, /fetch\("\/api\/web\/share"/);
  });

  it('the address bar link comes from the signed reportUrl, via history.replaceState, never a navigation', () => {
    assert.match(clientShare, /function pushPermalink/);
    assert.match(clientShare, /result\.reportUrl/);
    assert.match(clientShare, /window\.history\.replaceState/);
  });
});

describe('UrlScanFlow — reload restores only a verified report, never an unverified one', () => {
  it('the ?s= restore effect renders a result only from a verified restore, and a failure shows a notice', () => {
    const sIdx = src.indexOf('sp.get("s")');
    const sidIdx = src.indexOf('sp.get("session_id")');
    assert.ok(sIdx > -1 && sidIdx > -1 && sIdx < sidIdx, 'the ?s= restore must be checked before the Stripe session_id path');
    const block = src.slice(sIdx, sidIdx);
    assert.match(block, /if \(r\.ok\)/);
    assert.match(block, /setResult\(r\.result\)/);
    assert.match(block, /setPhase\("results"\)/);
    assert.match(block, /setShareNotice\(r\.notice\)/);
    assert.match(block, /return;/);
  });

  it('a scan that completes live also gets a permalink, not just a shared-in one', () => {
    const idx = src.indexOf('setResult(data);');
    assert.ok(idx > -1, 'startScan\'s setResult(data) call not found');
    assert.match(src.slice(idx, idx + 300), /pushPermalink\(data\)/);
  });

  it('resetting the flow (scan a different URL) clears the permalink from the address bar', () => {
    const idx = src.indexOf('function reset()');
    assert.ok(idx > -1);
    assert.match(src.slice(idx, idx + 700), /window\.history\.replaceState\(\{\}, "", window\.location\.pathname\)/);
  });
});

describe('UrlScanFlow — the existing result JSX renders the grade, not-checked list, and findings unconditionally', () => {
  // These already existed before item 3 — asserting them here proves the
  // restore path (which reuses the same `result` state and "results" phase
  // as a live scan) draws the full report, not a stripped-down view.
  it('the results phase renders HealthScoreCard with notCheckedModules', () => {
    // Issue #658 items 1-2 reformatted this call onto multiple lines (added
    // notCheckedReasons/scoreChangeNote props) — match the spread + prop on
    // the surrounding JSX block rather than one exact single-line shape.
    const idx = src.indexOf('<HealthScoreCard');
    assert.ok(idx > -1, 'HealthScoreCard JSX not found');
    const block = src.slice(idx, idx + 300);
    // A website scan with a siteGrade shows ONE grade; the Health Score card is the fallback (/wp, older links).
    assert.match(block, /\{\.\.\.result\.healthScore\}/);
    assert.match(block, /notCheckedModules=\{result\.notCheckedModules\}/);
  });

  it('the results phase renders the findings list, including the first finding', () => {
    assert.match(src, /result\.findings\.map\(\(f, i\) => \(/);
    assert.match(src, /<FindingRow key=\{`\$\{f\.ruleKey\}-\$\{i\}`\} finding=\{f\}/);
  });
});
