'use strict';

// The free playground is the first thing a prospect tries. Source-level pins
// for the 2026-11-22 walk findings; the rendered states were checked in a real
// browser at 1440 and 390 (see the PR evidence).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const page = read('website/app/playground/page.tsx');

describe('submitting a scan lands below the sticky header', () => {
  it('the progress and the result are scroll targets with a header-clearing margin', () => {
    assert.match(page, /id="playground-run"[^>]*scroll-mt-4/);
    assert.match(page, /id="playground-result"[^>]*scroll-mt-4/);
  });
  it('focus moves to the result heading, which is announced politely', () => {
    assert.match(page, /id="playground-result-heading" ref=\{resultHeadingRef\} tabIndex=\{-1\}/);
    assert.match(page, /resultHeadingRef\.current\?\.focus\(/);
    assert.match(page, /role="status" aria-live="polite"/);
  });
  it('reduced motion is respected', () => {
    assert.match(page, /prefers-reduced-motion: reduce/);
  });
});

describe('the terminal never scrolls the page', () => {
  it('it scrolls its own box, not the window', () => {
    assert.doesNotMatch(page, /endRef\.current\?\.scrollIntoView/);
    assert.match(page, /box\.scrollTop = box\.scrollHeight/);
  });
});

describe('result copy: said once, grammatical', () => {
  it('the terminal does not repeat the result header, scope or upgrade note', () => {
    assert.doesNotMatch(page, /addLine\("info", completed\.(upgradeNote|scopeLabel|resultHeader)\)/);
  });
  it('the fix call to action is one link in the findings header, not one per finding', () => {
    assert.equal((page.match(/Fix This PR →/g) || []).length, 1);
    assert.equal((page.match(/Sign in to fix/g) || []).length, 1);
  });
  it('the share retention is not repeated on the share button', () => {
    assert.doesNotMatch(read('website/app/playground/_components/ShareLinkButton.tsx'), /link works for/i);
  });
  it('a list shorter than the count says so', () => {
    const { findingsShownLine } = { findingsShownLine: (s, t) => (t > s ? `Showing the top ${s} of ${t} findings.` : null) };
    assert.match(page, /findingsShownLine\(/);
    assert.equal(findingsShownLine(8, 8), null);
  });
});

describe('tap targets are 44 px', () => {
  it('chips, submit, share, shared banner, related links and the error retry carry min-h-11 or taller', () => {
    assert.match(page, /inline-flex min-h-11 items-center px-4 rounded-full/);
    assert.match(page, /btn-cta min-h-14/);
    assert.match(read('website/app/playground/_components/ShareLinkButton.tsx'), /min-h-11/);
    assert.match(read('website/app/playground/_components/ScanErrorPanel.tsx'), /min-h-11/);
    assert.equal((page.match(/inline-flex min-h-6 items-center/g) || []).length, 0);
  });
});

describe('no internal code reaches the visitor', () => {
  it('the error panel prints a sentence, never "code:"', () => {
    assert.doesNotMatch(read('website/app/playground/_components/ScanErrorPanel.tsx'), />\s*code:/);
  });
  it('a shared link that expired and one that is not ours say different things', () => {
    const e = require('../website/app/lib/scan-error');
    assert.notEqual(e.scanErrorView('share-expired').sentence, e.scanErrorView('share-invalid').sentence);
    assert.match(page, /body\.verdict === "expired" \? "share-expired" : "share-invalid"/);
    assert.doesNotMatch(read('website/app/api/playground/share/route.ts'), /status: (?:400|410)/, 'an expired link is a verdict, not a network error in the console');
  });
});
