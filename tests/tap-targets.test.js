'use strict';

/**
 * GT-07 (outside reviewer, unauthenticated crawl of gatetest.io at 390x844,
 * 2026-09-26): mobile tap targets fail WCAG 2.5.8. Nav and footer links
 * measured 19px tall, /testing PR links 14px, the theme toggle 42x24, a
 * median of 48 undersized text targets per page (max 390 on /changelog).
 *
 * The fix lives at the source — the shared chrome (Navbar.tsx, Footer.tsx),
 * (the theme toggle was removed 2026-11-17), and the two hand-rolled list rows
 * (/testing's CycleRow, /changelog's EntryRow + ModuleChip) — not per page.
 * This test reads those five files as text and asserts every interactive
 * element they render carries an explicit min-height or min-width utility
 * class (min-h-6, min-h-11, min-w-6, min-w-11, or a fixed h-11/w-11 box), so
 * the hit area is verifiable from source rather than implied by padding and
 * line-height arithmetic that can silently regress.
 *
 * Control pair: `isSized()` below is the probe every assertion in this file
 * runs through. Before trusting it against real source, the first describe
 * block proves it actually discriminates — a fixture string carrying the
 * class passes, a fixture string identical to the pre-fix Footer.tsx
 * className (the real offending line, word for word) fails. A probe that
 * reports silence needs its own positive control first (Doctrine #3).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..', 'website', 'app');
const read = (p) => fs.readFileSync(p, 'utf8');

// 24px (min-h-6 / min-w-6) is the WCAG 2.5.8 minimum; 44px (min-h-11 /
// min-w-11, or a fixed h-11/w-11 box like the hamburger button) is the AAA
// target this repo aims for on the primary mobile nav and the theme toggle.
// Deliberately narrow so it does not match unrelated sizing like h-6 icons
// or h-16 header bars.
const SIZED_RE = /\b(min-h-(?:6|11)|min-w-(?:6|11))\b/;
const FIXED_BOX_RE = /\bw-11\b[^"'`]*\bh-11\b|\bh-11\b[^"'`]*\bw-11\b/;

function isSized(classAttr) {
  return SIZED_RE.test(classAttr) || FIXED_BOX_RE.test(classAttr);
}

/** A link whose label may be shorter than 24px needs both dimensions. */
const bothSized = (cls) => /\bmin-h-(?:6|11)\b/.test(cls) && /\bmin-w-(?:6|11)\b/.test(cls);

describe('tap-targets helper — control pair', () => {
  it('positive control: a className carrying min-h-6 is sized', () => {
    assert.equal(isSized('inline-flex items-center min-h-6 text-sm text-muted'), true);
  });

  it('positive control: a fixed w-11 h-11 box is sized', () => {
    assert.equal(isSized('inline-flex items-center justify-center w-11 h-11 rounded-lg'), true);
  });

  it('negative control: the real pre-fix Footer.tsx className is NOT sized', () => {
    // This is the exact className GT-07's 19px footer links carried before
    // this fix (still verified live against the file below in a moment).
    assert.equal(isSized('text-sm text-muted hover:text-foreground transition-colors'), false);
  });

  it('negative control: the real pre-fix /testing PR link className is NOT sized', () => {
    assert.equal(isSized('text-accent hover:underline font-mono text-xs break-words'), false);
  });
});

describe('Navbar.tsx — shared chrome', () => {
  const file = path.join(APP, 'components', 'Navbar.tsx');
  const src = read(file);

  it('LINK (desktop group toggles, top nav links, sign-in) is sized', () => {
    const m = src.match(/const LINK = "([^"]+)";/);
    assert.ok(m, 'LINK constant not found in Navbar.tsx');
    assert.equal(isSized(m[1]), true, `LINK = "${m[1]}"`);
  });

  it('ItemLink (desktop mega-menu items + phone sheet items) is sized to 44px', () => {
    const parts = read(path.join(APP, 'components', 'NavParts.tsx'));
    const m = parts.match(/const cls = `([^`]+)`;/);
    assert.ok(m, 'ItemLink cls template not found in NavParts.tsx');
    assert.match(m[1], /min-h-11/, `cls = "${m[1]}"`);
  });

  it('desktop Scan free button is sized', () => {
    // Scan free is filled everywhere but "/", where it steps down to an
    // outline (scanAction) — the sizing classes follow either branch.
    assert.match(src, /"btn-cta" : "[^"]*"\} inline-flex items-center min-h-6 px-4 py-2/);
  });

  it('the phone hamburger and the sheet close button are fixed 44x44 boxes', () => {
    assert.match(src, /w-11 h-11 -mr-2/);
    assert.match(read(path.join(APP, 'components', 'NavMobileSheet.tsx')), /w-11 h-11 -mr-2/);
  });

  const sheet = read(path.join(APP, 'components', 'NavMobileSheet.tsx'));

  it('phone sheet bottom nav links (Docs, Pricing) are sized to 44px', () => {
    assert.match(sheet, /flex items-center min-h-11 px-3 py-3 font-medium \$\{pathname/);
  });

  // The account control (Sign in, or the signed-in monogram) lives in
  // AccountLink.tsx since onboarding PR 6; the drawer renders its 44px variant.
  it('phone drawer account control (sign-in link or avatar) is sized to 44px', () => {
    assert.match(sheet, /<AccountLink account=\{account\} variant="drawer"/);
    const account = read(path.join(APP, 'components', 'AccountLink.tsx'));
    assert.match(account, /"flex items-center min-h-11 px-3 py-3 font-medium text-foreground"/, 'signed-out drawer link');
    assert.match(account, /className="flex items-center gap-3 min-h-11 px-3 py-3 font-medium text-foreground"/, 'signed-in drawer link');
    assert.match(account, /className="inline-flex items-center justify-center min-h-6 min-w-6 rounded-full"/, 'signed-in bar link');
  });

  it('phone drawer Scan free button is sized to 44px', () => {
    const count = (sheet.match(/flex items-center justify-center min-h-11 text-center px-4 py-3/g) || []).length;
    assert.equal(count, 1, 'expected the drawer Scan-free button sized');
  });
});

describe('ThemeToggle.tsx — removed with the three-state theme (public site is one dark theme)', () => {
  // The toggle's 44x44 radio buttons were pinned here. The control is gone
  // (tests/theme-toggle.test.js pins that), so its hit area cannot regress:
  // assert that no radio-sized control hides in the header either. The
  // hamburger that shares its row keeps its fixed 44px box (test above).
  it('the file is gone and the header renders no radio control', () => {
    assert.equal(fs.existsSync(path.join(APP, 'components', 'ThemeToggle.tsx')), false);
    assert.doesNotMatch(read(path.join(APP, 'components', 'Navbar.tsx')), /role="radio/);
  });
});

describe('Footer.tsx — footer link list', () => {
  const file = path.join(APP, 'components', 'Footer.tsx');
  const src = read(file);

  it('every footer link carries the one sized className (FOOT_LINK), and no bare className survives', () => {
    const m = src.match(/const FOOT_LINK = "([^"]+)";/);
    assert.ok(m, 'FOOT_LINK constant not found in Footer.tsx');
    assert.equal(isSized(m[1]), true, `FOOT_LINK = "${m[1]}"`);
    // A short label needs the width too: "CLI" measured 21x24 on gatetest.io (2026-11-30).
    const nav = read(path.join(APP, 'components', 'Navbar.tsx')).match(/const LINK = "([^"]+)";/)[1];
    for (const cls of [m[1], nav]) assert.ok(bothSized(cls), cls);
    assert.equal(bothSized(m[1].replace(' min-w-6', '')), false, 'control: the 21x24 class string fails');
    const bare = (src.match(/text-sm text-muted hover:text-foreground transition-colors/g) || []).length;
    assert.equal(bare, 1, 'the class string appears once, in the constant');
    // Every plain-string className on an anchor or Link is itself sized; the rest go through FOOT_LINK.
    const others = src.match(/<(?:a|Link) [^>]*className="[^"]*"/g) || [];
    for (const o of others) assert.match(o, /min-h-(6|11)/, `unsized footer link: ${o}`);
    assert.ok((src.match(/FOOT_LINK/g) || []).length >= 6, 'footer links are rendered through FOOT_LINK');
  });
});

describe('/testing page.tsx — CycleRow PR links', () => {
  const file = path.join(APP, 'testing', 'page.tsx');
  const src = read(file);

  it('both the bug-injection PR link and the fix PR link are sized', () => {
    const count = (src.match(/inline-flex items-center min-h-6 text-accent hover:underline font-mono text-xs break-words/g) || []).length;
    assert.equal(count, 2, `expected 2 sized PR links in CycleRow, found ${count}`);
  });
});

describe('/changelog page.tsx — release notes (summaries and the history link)', () => {
  const file = path.join(APP, 'changelog', 'page.tsx');
  const src = read(file);

  it('every <summary> and the full-history link is sized', () => {
    const tags = src.match(/<(?:summary|a) [^>]*className="[^"]+"/g) || [];
    assert.ok(tags.length >= 3, `expected the summaries and the history link, found ${tags.length}`);
    for (const t of tags) assert.equal(isSized(t.match(/className="([^"]+)"/)[1]), true, t);
  });
});
