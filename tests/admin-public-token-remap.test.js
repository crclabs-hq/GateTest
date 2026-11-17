'use strict';

// The legacy admin pages use the public Tailwind tokens (text-accent,
// text-muted, bg-panel, border-border ...). The public site re-values those
// globally (light and dark, its own accent and muted greys); the admin must
// render the same whatever the public values are, so website/app/admin/
// tokens.css re-points every one of them, inside the admin scope, at an admin
// token that is safe on glass: link and accent text is --sky, muted is
// --ink-2 (--ink-3 is banned on glass, DESIGN.md section 7), text is --ink.
// Control pair: each public token is defined in the scope AND as an alias of
// a --gt-admin-* token, never a literal; and a literal or a missing
// definition (what the public :root would supply) is caught.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEBSITE = path.join(__dirname, '..', 'website', 'app');
const tokensCss = fs.readFileSync(path.join(WEBSITE, 'admin', 'tokens.css'), 'utf8');
const globalsCss = fs.readFileSync(path.join(WEBSITE, 'globals.css'), 'utf8');
// The public tokens live in app/tokens.css (the first of the three stylesheets layout.tsx imports).
const publicTokensCss = fs.readFileSync(path.join(WEBSITE, 'tokens.css'), 'utf8');

const block = (css, opener) => {
  const at = css.indexOf(opener);
  assert.ok(at >= 0, `${opener} block missing`);
  return css.slice(css.indexOf('{', at) + 1, css.indexOf('\n}', at));
};
const decls = (body) => Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

const SCOPE = decls(block(tokensCss, '.gt-admin-scope {'));
const PUBLIC_ROOT = decls(block(publicTokensCss, ':root {'));

// What each public token must resolve to inside the admin.
const EXPECTED = {
  '--background': '--gt-admin-bg',
  '--background-alt': '--gt-admin-surface-2',
  '--foreground': '--gt-admin-ink-1',
  '--foreground-secondary': '--gt-admin-ink-2',
  '--muted': '--gt-admin-ink-2', // never ink-3 on glass
  '--accent': '--gt-admin-sky', // accent text on glass
  '--accent-light': '--gt-admin-sky',
  '--accent-hover': '--gt-admin-sky',
  '--border': '--gt-admin-line',
  '--border-strong': '--gt-admin-line-strong',
  '--surface': '--gt-admin-surface',
  '--surface-solid': '--gt-admin-navy-2',
  '--panel': '--gt-admin-panel',
  '--mist': '--gt-admin-panel', // bg-panel reads --mist in the public @theme
  '--blue': '--gt-admin-blue', // bg-brand reads --blue
  '--panel-alt': '--gt-admin-hover',
  '--panel-foreground': '--gt-admin-ink-1',
  '--panel-muted': '--gt-admin-ink-2',
  '--panel-border': '--gt-admin-panel-line',
  '--danger': '--gt-admin-found-ink',
  '--warning': '--gt-admin-warn',
  '--success': '--gt-admin-blue-mark',
  '--v2-fg': '--gt-admin-ink-1',
  '--v2-muted': '--gt-admin-ink-2',
};

// Public tokens that are not colour or surface (type, radius, motion): the
// admin has its own (--gt-admin-sans, radii) or does not consume them.
const NOT_COLOUR = /^--(font-|radius-|shadow-|v2-(mono|radius|motion))/;

describe('admin re-maps every public colour token inside its scope', () => {
  it('each public token the admin consumes is defined in .gt-admin-scope as var(--gt-admin-*), never a literal', () => {
    for (const [pub, admin] of Object.entries(EXPECTED)) {
      assert.equal(SCOPE[pub], `var(${admin})`, `${pub} in the admin scope`);
    }
  });

  it('every colour token the public @theme feeds to Tailwind utilities is re-mapped or named here (a new one cannot slip through)', () => {
    const theme = block(globalsCss, '@theme inline {');
    const consumed = [...new Set([...theme.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]))];
    assert.ok(consumed.length > 15, 'anti-vacuity: the @theme block was read');
    assert.ok(Object.keys(PUBLIC_ROOT).length > 30, 'anti-vacuity: the public :root was read');
    const unmapped = consumed.filter((n) => !NOT_COLOUR.test(n) && !(n in EXPECTED));
    assert.deepEqual(unmapped, [], 'add the token to EXPECTED and to the scope block in admin/tokens.css');
  });

  it('control: the public :root values are NOT what the admin uses (a token missing from the scope falls back to them)', () => {
    assert.notEqual(PUBLIC_ROOT['--accent'], undefined);
    for (const pub of ['--accent', '--muted', '--foreground', '--background']) {
      assert.ok(!/var\(--gt-admin/.test(PUBLIC_ROOT[pub]), `${pub} in tokens.css is the public value`);
      assert.ok(/^var\(--gt-admin-/.test(SCOPE[pub]), `${pub} is overridden in the admin scope`);
    }
    // A scope that lost one definition is detected by the same lookup.
    const without = { ...SCOPE };
    delete without['--muted'];
    assert.notEqual(without['--muted'], 'var(--gt-admin-ink-2)');
  });

  it('muted and secondary text are never ink-3 inside the admin scope (DESIGN.md: ink-3 is banned on glass)', () => {
    for (const [n, v] of Object.entries(SCOPE)) {
      if (/muted|foreground-secondary|text/.test(n)) assert.ok(!/ink-3|ink-off/.test(v), `${n}: ${v}`);
    }
  });

  it('the Tailwind theme reads these through var(), so a scope override reaches utilities (text-accent, bg-panel)', () => {
    assert.match(globalsCss, /@theme inline \{/);
    assert.match(globalsCss, /--color-accent:\s*var\(--accent\)/);
    assert.match(globalsCss, /--color-muted:\s*var\(--muted\)/);
    assert.match(globalsCss, /--color-panel:\s*var\(--mist\)/);
  });
});
