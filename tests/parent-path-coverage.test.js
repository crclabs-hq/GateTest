'use strict';

// A visitor who trims a URL ("/github/setup" -> "/github") must not hit a 404.
// scripts/ops/list-parent-path-gaps.js walks website/app and names every
// ancestor path that has descendant pages but no page, route or config
// redirect of its own. This test fails on any gap outside ALLOWED, and proves
// the lister itself with a scratch tree (control pair).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findGaps } = require('../scripts/ops/list-parent-path-gaps.js');
const { makeTempDir } = require('./helpers/tmp-dir');

const APP = path.join(__dirname, '..', 'website', 'app');

// Parents deliberately without a page. Each needs a reason.
const ALLOWED = {
  // Owner's area (website/app/admin/**, another session); admin is sign-in
  // gated and a trimmed /admin/integrations is not a public path.
  '/admin/integrations': 'admin-gated, owned by the admin session',
  // GT-D.8 grade pages are dark behind GATETEST_GRADE_PAGES_ENABLED and linked from nowhere; there is no
  // public /r index and an owner-only path would invite probing which owners exist. Give them a parent
  // page (or redirect) in the PR that turns the flag on.
  '/r': 'dark grade pages (GT-D.8): no public parent while the flag is off',
  '/r/[owner]': 'dark grade pages (GT-D.8): no public parent while the flag is off',
  '/site': 'dark grade pages (GT-D.8): no public parent while the flag is off',
};

// Gaps whose fix is in another open PR (#9769, branch fix/public-index-nav,
// adds the /legal and /score index pages). They are tolerated here and NEVER
// fail as stale, so main stays green whichever PR merges first; a stale entry
// only prints a note. Delete this set once #9769 is on main (added 2026-11-21).
// '/product': this branch (design/reports-security-pages, #10188) adds /product/signed-reports;
// the /product index page is added by #10190 (design/product-tier-pages, website/app/product/page.tsx).
// Delete '/product' here once #10190 is on main (added 2026-11-24).
const FIXED_ELSEWHERE = new Set(['/legal', '/score', '/product']);

function scratch(files) {
  const root = makeTempDir('parent-paths-');
  const app = path.join(root, 'app');
  for (const f of files) {
    const p = path.join(app, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'export default function P(){return null}\n');
  }
  return app;
}

describe('parent-path coverage', () => {
  it('the real site has no parent-path 404 outside the allow-list', () => {
    const gaps = findGaps(APP).filter((g) => !(g.path in ALLOWED) && !FIXED_ELSEWHERE.has(g.path));
    assert.deepEqual(gaps, [], `parent paths with no page or redirect: ${gaps.map((g) => g.path).join(', ')}`);
  });

  it('every allow-list entry is still a real gap (no stale entries)', () => {
    const live = new Set(findGaps(APP).map((g) => g.path));
    for (const p of Object.keys(ALLOWED)) assert.ok(live.has(p), `${p} is no longer a gap: remove it from ALLOWED`);
  });

  it('cross-PR entries: a stale one is only a printed note, never a failure', () => {
    const live = new Set(findGaps(APP).map((g) => g.path));
    for (const p of FIXED_ELSEWHERE) {
      if (!live.has(p)) console.log(`note: ${p} is no longer a gap; delete it from FIXED_ELSEWHERE`);
    }
  });

  it('control: a scratch tree with a gap is reported', () => {
    const gaps = findGaps(scratch(['sec/a/page.tsx', 'sec/b/page.tsx']));
    assert.deepEqual(gaps.map((g) => g.path), ['/sec']);
  });

  it('control: the same tree with an index passes; groups are transparent; private and api are skipped', () => {
    const app = scratch(['sec/page.tsx', 'sec/a/page.tsx', '(g)/x/page.tsx', '_p/z/page.tsx', 'api/q/route.ts']);
    assert.deepEqual(findGaps(app), []);
  });

  it('control: a dynamic-only child makes its parent a gap, and a bare dynamic directory too', () => {
    const gaps = findGaps(scratch(['s/[o]/[r]/page.tsx'])).map((g) => g.path);
    assert.deepEqual(gaps, ['/s', '/s/[o]']);
  });

  it('control: an optional catch-all serves its parent; a required one does not', () => {
    assert.deepEqual(findGaps(scratch(['d/[[...x]]/page.tsx'])), []);
    assert.deepEqual(findGaps(scratch(['d/[...x]/page.tsx'])).map((g) => g.path), ['/d']);
  });

  it('control: intercepting-route folders are not URL segments; groups are transparent', () => {
    assert.deepEqual(findGaps(scratch(['i/page.tsx', 'i/(.)photo/page.tsx', 'i/(..)a/b/page.tsx', 'i/(...)c/page.tsx'])), []);
    assert.deepEqual(findGaps(scratch(['(g)/s/[o]/page.tsx'])).map((g) => g.path), ['/s']);
    assert.deepEqual(findGaps(scratch(['(g)/s/page.tsx', '(g)/s/[o]/page.tsx'])), []);
  });

  it('control: /connect and /github (the 2026-11-21 gaps) resolve via config redirects', () => {
    const cfg = fs.readFileSync(path.join(__dirname, '..', 'website', 'next.config.ts'), 'utf8');
    assert.match(cfg, /source: "\/github", destination: "\/github\/setup"/);
    assert.match(cfg, /source: "\/connect", destination: "\/connect\/merjax"/);
    assert.match(cfg, /source: "\/score\/:owner", destination: "\/score"/);
  });
});
