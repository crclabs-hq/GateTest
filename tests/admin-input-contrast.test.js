'use strict';

// ADMIN INPUT CONTRAST — 2026-10-01, Craig: "when we enter information into
// the white bars i can barely see the writing". Measured in Chromium before
// the fix: the Platforms org box and all three GitHub Accounts boxes rendered
// typed text at 1.18:1 in dark mode (near-white on white); after it, every one
// of 38 admin inputs across 18 views was >= 15:1 in both themes. The admin is
// dark only since DESIGN.md (2026-11-16): the same two causes are closed on
// the one navy palette, and an input sits on the glass-panel fill with a
// visible sky focus ring.
//
// Two causes, both closed in website/app/admin/admin.css:
//   1. inputs had no colours of their own and inherited the wrapper's text;
//   2. older tabs use light-only Tailwind utilities (bg-white, text-gray-*)
//      that stayed light while the admin shell turned dark.
// This file pins both: the input rule exists, and every light-only utility an
// admin file uses has a theme-aware mapping. A new `bg-gray-200` in an admin
// tab fails here until admin.css maps it (or the tab uses --gt-admin-* tokens).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ADMIN = path.join(__dirname, '..', 'website', 'app', 'admin');
const css = fs.readFileSync(path.join(ADMIN, 'admin.css'), 'utf8');
// The theme values live in tokens.css since admin PR #1; admin.css is structure.
const tokensCss = fs.readFileSync(path.join(ADMIN, 'tokens.css'), 'utf8');

function adminSources(dir = ADMIN, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) adminSources(full, out);
    else if (name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

// Light-only utilities that make text or surfaces unreadable in dark mode.
// Utilities that are dark on purpose (bg-gray-900 panels, text-white on a
// coloured button, text-gray-300 inside a dark panel) are not in scope.
const LIGHT_ONLY = /(?<![\w:/-])(?:hover:)?(?:bg-white|bg-(?:gray|slate)-(?:50|100)|text-black|text-(?:gray|slate)-(?:400|500|600|700|800|900)|border-(?:gray|slate)-(?:100|200|300)|divide-gray-100)(?![\w/-])/g;

describe('admin input contrast', () => {
  it('every admin text input, textarea and select takes theme colours from --gt-admin-* tokens', () => {
    const rule = css.match(/\.gt-admin-root :is\(input:not\([^{]*\{([^}]*)\}/);
    assert.ok(rule, 'the admin input rule is missing from admin.css');
    assert.match(rule[1], /background-color:\s*var\(--gt-admin-field\)/);
    assert.match(rule[1], /color:\s*var\(--gt-admin-ink-1\)/);
    assert.match(rule[1], /border-color:\s*var\(--gt-admin-panel-line\)/);
    assert.match(css, /\.gt-admin-root :is\(input, textarea, select\):focus-visible\s*\{[^}]*outline:\s*2px solid var\(--gt-admin-sky\)/);
    assert.match(css, /\.gt-admin-root :is\(input, textarea\)::placeholder\s*\{[^}]*color:\s*var\(--gt-admin-ink-3\)/);
  });

  it('admin.css is not inside a Tailwind @layer, so its rules beat utility classes', () => {
    assert.doesNotMatch(css, /^\s*@layer\b/m);
  });

  it('every light-only utility used under website/app/admin has a theme-aware mapping', () => {
    const used = new Set();
    for (const file of adminSources()) {
      for (const m of fs.readFileSync(file, 'utf8').matchAll(LIGHT_ONLY)) used.add(m[0]);
    }
    assert.ok(used.has('bg-white'), 'control: the scan must see the utilities it guards');
    const unmapped = [...used].filter((u) => {
      const selector = `.${u.replace(':', '\\:')}`;
      return !css.includes(selector + ' ') && !css.includes(selector + ',') && !css.includes(selector + ')') && !css.includes(selector + ':hover');
    });
    assert.deepEqual(unmapped, [], `admin.css has no dark-mode mapping for: ${unmapped.join(', ')}`);
  });

  it('the mapped values alias a canonical token that the one dark :root defines exactly once', () => {
    for (const token of ['--gt-admin-l-card', '--gt-admin-l-text-strong', '--gt-admin-l-text-4', '--gt-admin-l-line']) {
      const alias = tokensCss.match(new RegExp(`${token}:\\s*var\\((--gt-admin-[a-z0-9-]+)\\);`));
      assert.ok(alias, `${token} must be a single var() alias of a canonical token in tokens.css`);
      assert.equal(tokensCss.split(`${token}:`).length - 1, 1, `${token} must be defined exactly once`);
      // The canonical token is itself defined once (a literal, or an alias of one defined once),
      // in the single palette; there is no second theme block to keep in step.
      const defs = tokensCss.split(`${alias[1]}:`).length - 1;
      assert.equal(defs, 1, `${alias[1]} (behind ${token}) must be defined exactly once (found ${defs})`);
    }
    assert.doesNotMatch(tokensCss, /prefers-color-scheme|data-theme/, 'one dark palette: no second theme block');
  });
});
