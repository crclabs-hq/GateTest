/**
 * The public site is ONE dark theme (DESIGN.md section 2, Craig 2026-11-16).
 *
 * This file used to pin the three-state theme control of issue #690: a
 * pre-hydration script that stamped `data-theme`, a System / Light / Dark
 * radiogroup in the header, and a light palette plus a prefers-color-scheme
 * branch in globals.css. All of that was removed on purpose. What these tests
 * pin now, with the same strength, is the new contract:
 *
 *   - the control, its script and its storage key are gone from the public
 *     chrome (a returning visitor's old stored choice is inert);
 *   - nothing on the public side stamps `data-theme` on <html>;
 *   - globals.css has one palette: no light block, no prefers-color-scheme
 *     branch, no [data-theme] selector, `color-scheme: dark`;
 *   - the browser's own chrome agrees (viewport themeColor is the navy ground
 *     token and colorScheme is dark).
 *
 * The operator console under /admin keeps its own theme script and toggle
 * (website/app/admin/); it is out of scope here and untouched.
 *
 * Control pair (Doctrine #3): `stampsTheme` and `hasLightBranch` are run on a
 * fixture that really contains the old behaviour (must fire) and on the real
 * files (must stay quiet), so a probe that reports silence is proven first.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const read = (...p) => fs.readFileSync(path.join(APP, ...p), 'utf8');

const LAYOUT = read('layout.tsx');
const NAVBAR = read('components', 'Navbar.tsx');
// The stylesheet is three files imported in order (tokens.css, gloss.css, globals.css).
const GLOBALS = ['tokens.css', 'gloss.css', 'globals.css'].map((f) => read(f)).join('\n');

function declaredViewport() {
  const m = LAYOUT.match(/export const viewport: Viewport = \{[\s\S]*?\};/);
  assert.ok(m, 'viewport export not found in layout.tsx');
  return m[0];
}

/** Source that writes a data-theme attribute on the document element. */
function stampsTheme(src) {
  return /setAttribute\(\s*["']data-theme["']/.test(src) || /\bTHEME_INIT_SCRIPT\b/.test(src);
}

// The old tests scraped THEME_STORAGE_KEY and THEME_INIT_SCRIPT out of
// ThemeToggle.tsx and asserted each export was present. Those exports are gone
// on purpose; the same "is it declared where it should be" question is asked
// of what replaced them: the viewport export (themeColor, colorScheme) and the
// token file's color-scheme declaration.
function declaredColorScheme() {
  const m = read('tokens.css').match(/:root\s*\{[^}]*color-scheme:\s*dark/);
  assert.ok(m, 'color-scheme: dark not found in the :root block of tokens.css');
  return m[0];
}

/** CSS that still carries a light/system palette switch. */
function hasLightBranch(css) {
  return /prefers-color-scheme/.test(css) || /\[data-theme/.test(css);
}

describe('probes: control pair', () => {
  it('stampsTheme fires on the old pre-hydration script and stays quiet on plain source', () => {
    assert.strictEqual(stampsTheme("document.documentElement.setAttribute('data-theme', v)"), true);
    assert.strictEqual(stampsTheme('import { THEME_INIT_SCRIPT } from "./components/ThemeToggle";'), true);
    assert.strictEqual(stampsTheme('<html lang="en" className="h-full">'), false);
  });

  it('hasLightBranch fires on the old three-state palette and stays quiet on one palette', () => {
    assert.strictEqual(hasLightBranch('@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --a: 1 } }'), true);
    assert.strictEqual(hasLightBranch(':root[data-theme="dark"] { --a: 1 }'), true);
    assert.strictEqual(hasLightBranch(':root { color-scheme: dark; --a: 1 }'), false);
  });
});

describe('the theme control is gone from the public site', () => {
  it('ThemeToggle.tsx no longer exists under components/', () => {
    assert.strictEqual(fs.existsSync(path.join(APP, 'components', 'ThemeToggle.tsx')), false);
  });

  it('the header renders no theme control, desktop or drawer', () => {
    assert.doesNotMatch(NAVBAR, /ThemeToggle/);
    assert.doesNotMatch(NAVBAR, /role="radiogroup"/);
    assert.doesNotMatch(NAVBAR, />\s*Theme\s*</);
  });

  it('no public file imports the removed module or its storage key', () => {
    const offenders = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'admin') walk(full); continue; }
        if (!/\.(tsx?|jsx?)$/.test(e.name)) continue;
        if (/components\/ThemeToggle|THEME_STORAGE_KEY|gatetest-theme\b/.test(fs.readFileSync(full, 'utf8'))) {
          offenders.push(path.relative(APP, full));
        }
      }
    };
    walk(APP);
    assert.deepStrictEqual(offenders, []);
  });
});

describe('nothing on the public side stamps data-theme', () => {
  it('layout.tsx has no theme script and no THEME_INIT_SCRIPT', () => {
    assert.strictEqual(stampsTheme(LAYOUT), false);
  });

  it('the root <head> carries no inline script before the manifest link', () => {
    const head = LAYOUT.slice(LAYOUT.indexOf('<head>'), LAYOUT.indexOf('</head>'));
    assert.doesNotMatch(head, /<script\b/);
  });

  it('the navbar does not touch data-theme', () => {
    assert.strictEqual(stampsTheme(NAVBAR), false);
    assert.doesNotMatch(NAVBAR, /data-theme/);
  });
});

describe('globals.css is one dark palette', () => {
  it('has no prefers-color-scheme branch and no [data-theme] selector', () => {
    assert.strictEqual(hasLightBranch(GLOBALS), false);
  });

  it('globals.css imports the token file and the gloss layer, and no second palette lives anywhere', () => {
    const g = read('globals.css');
    assert.match(g, /@import "\.\/tokens\.css";/);
    assert.match(g, /@import "\.\/gloss\.css";/);
    assert.strictEqual((GLOBALS.match(/:root\s*\{/g) || []).length, 1, 'exactly one :root token block');
    assert.strictEqual(fs.existsSync(path.join(APP, 'light.css')), false);
  });

  it('declares color-scheme: dark on :root', () => {
    assert.match(GLOBALS, /:root\s*\{[^}]*color-scheme:\s*dark/);
  });

  it('every legacy token still exists, so no component lost a name', () => {
    for (const name of ['--background', '--background-alt', '--foreground', '--foreground-secondary', '--muted', '--border', '--border-strong', '--surface', '--surface-solid', '--accent', '--accent-light', '--accent-hover', '--success', '--warning', '--danger', '--v2-bg', '--v2-fg', '--v2-line', '--v2-accent', '--v2-ok', '--v2-warn', '--v2-bad']) {
      assert.match(GLOBALS, new RegExp(`\\n  ${name}:`), `${name} missing from the :root block`);
    }
  });
});

describe('no public chrome reads or writes a stored theme (a visitor\'s old stored choice is inert)', () => {
  const SHELL = ['layout.tsx', path.join('components', 'Navbar.tsx'), path.join('components', 'Footer.tsx'), path.join('components', 'SiteChrome.tsx')];

  it('layout, navbar, footer and site chrome never touch localStorage for a theme', () => {
    for (const f of SHELL) {
      const src = read(f);
      assert.doesNotMatch(src, /localStorage[^;\n]*theme/i, `${f} reads or writes a stored theme`);
      assert.doesNotMatch(src, /getItem\(\s*["']gatetest-theme/, `${f} reads the retired theme key`);
    }
  });

  it('the footer carries no theme control either', () => {
    assert.doesNotMatch(read('components', 'Footer.tsx'), /ThemeToggle|role="radio/);
  });

  it('SiteChrome still opts /admin out, so the console keeps its own theme', () => {
    assert.match(read('components', 'SiteChrome.tsx'), /NO_CHROME_PREFIXES = \["\/admin"\]/);
  });

  it('the manifest link is the first thing in <head> now that no script precedes it', () => {
    const head = LAYOUT.slice(LAYOUT.indexOf('<head>'), LAYOUT.indexOf('</head>'));
    assert.match(head.trim().replace(/^<head>\s*/, ''), /^<link rel="manifest"/);
  });
});

describe('the declarations exist in their new homes', () => {
  it('layout.tsx declares a viewport with themeColor and colorScheme', () => {
    const v = declaredViewport();
    assert.match(v, /themeColor/);
    assert.match(v, /colorScheme/);
  });

  it('tokens.css declares color-scheme: dark', () => {
    assert.match(declaredColorScheme(), /color-scheme:\s*dark/);
  });
});

describe('the browser chrome agrees with the page', () => {
  it('viewport themeColor is the --ground token and colorScheme is dark', () => {
    const navy = GLOBALS.match(/--ground:\s*(#[0-9a-fA-F]{6})/);
    assert.ok(navy, '--ground not found in globals.css');
    const theme = LAYOUT.match(/themeColor:\s*"(#[0-9a-fA-F]{6})"/);
    assert.ok(theme, 'themeColor not found in layout.tsx');
    assert.strictEqual(theme[1].toLowerCase(), navy[1].toLowerCase());
    assert.match(LAYOUT, /colorScheme:\s*"dark"/);
  });
});
