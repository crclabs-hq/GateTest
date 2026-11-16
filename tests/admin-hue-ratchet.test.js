'use strict';

// ADMIN COLOUR LAW — the admin's tokens, type and amber rule, pinned to DESIGN.md.
//
// History: admin PR #1 (docs/admin-audit/05-synthesis.md §2) pinned a White /
// Black pair with a teal accent and "no warm hue anywhere". Craig accepted a
// new direction on 2026-11-16 (DESIGN.md): the admin is DARK ONLY, deep matte
// navy, frosted-glass panels, Schibsted Grotesk. Amber now has exactly one
// job — it marks a finding — and "passed" is blue. This file replaces the
// old law with the new one (DESIGN.md section 9: rewritten, never deleted).
//
// What this file pins:
//   1. the colour law itself (website/app/lib/admin-hue.js — the one
//      definition the browser walk in website/e2e/admin-tokens.spec.ts also
//      imports), and the DESIGN.md table parser;
//   2. the token contract in website/app/admin/tokens.css: its palette EQUALS
//      DESIGN.md's dark-surface table (parsed from that file, so there is one
//      definition), one palette only, legacy names as pure aliases, WCAG
//      contrast on the navy ground and on a glass panel, no green;
//   3. the amber rule: amber tokens are used only where a selector says
//      finding / danger / warning, never by accent, nav, focus or a primary
//      button (with a control pair: a planted misuse fails, the real files pass);
//   4. a per-file SOURCE ratchet: a new warm utility, literal or pictographic
//      glyph (emoji paint their own colour; zero allowed) anywhere under
//      website/app/admin fails here, and a file that drops below its pinned
//      count fails until the pin is lowered — the allowlist only shrinks;
//   5. the legacy warm utilities each map to the finding family, and a
//      mapping nothing uses is deleted;
//   6. Schibsted Grotesk and Geist Mono self-hosted, and the retired theme
//      toggle really gone.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const hue = require('../website/app/lib/admin-hue.js');

const ROOT = path.join(__dirname, '..');
const ADMIN = path.join(ROOT, 'website', 'app', 'admin');
const FONTS = path.join(ROOT, 'website', 'public', 'fonts');
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const tokensCss = read(ADMIN, 'tokens.css');
const adminCss = read(ADMIN, 'admin.css');
const DESIGN = hue.parseDesignTokens(read(ROOT, 'DESIGN.md'));

// Per-file count of warm utilities + warm literals still in admin source.
// ONLY EVER LOWER THESE. A file reaching zero leaves the list; the list
// reaching empty is first-wave PR #12's exit criterion.
const RATCHET = Object.freeze({
  'compliance/page.tsx': 20,
  'feedback/page.tsx': 5,
  'integrations/tallrig/page.tsx': 3,
  'learning/page.tsx': 13,
  'pipeline-trace/formatters.ts': 2,
  'pipeline-trace/LiveScanFeed.tsx': 6,
  'pipeline-trace/page.tsx': 22,
  'tabs/KeysTab.tsx': 4,
  'tabs/NuclearFixSnippets.tsx': 3,
  'tabs/PlatformSiblings.tsx': 10,
  'tabs/PlatformsTab.tsx': 4,
  'tabs/ScansTab.tsx': 4,
  'tabs/ServerScanTab.tsx': 13,
  'tabs/WatchdogBriefing.tsx': 7,
  'tabs/WatchdogPanel.tsx': 15,
  'tabs/WatchdogTab.tsx': 11,
  'triage/FleetIntelligencePanel.tsx': 3,
  'triage/page.tsx': 17,
  'ui.tsx': 3,
});

function adminSources(dir = ADMIN, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) adminSources(full, out);
    else if (/\.(tsx?|jsx?|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const rel = (file) => path.relative(ADMIN, file).split(path.sep).join('/');
// tokens.css is where the palette and the legacy-utility mappings are NAMED.
const scanned = () => adminSources().filter((f) => rel(f) !== 'tokens.css');
// The flagged console keeps its own second palette until its own stage.
const notConsole = (f) => !rel(f).startsWith('(console)/');

/** `--name: value;` declarations of one CSS block, as {name: value}. */
const parseDecls = (body) =>
  Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const rootBlock = tokensCss.match(/^:root \{([^}]*)\}/m);
const ROOT_TOKENS = parseDecls(rootBlock ? rootBlock[1] : '');
const token = (name) => ROOT_TOKENS[`--gt-admin-${name}`];

/** Same colour, however it is written (`.3` vs `0.3`, `#F08A3C` vs `#f08a3c`). */
function sameColour(a, b) {
  const x = hue.parseColor(a);
  const y = hue.parseColor(b);
  if (!x || !y) return false;
  return ['r', 'g', 'b', 'a'].every((k) => Math.abs(x[k] - y[k]) < 1 / 512);
}

assert.ok(rootBlock, 'tokens.css must keep its one :root palette block');

const AMBER_USE = /var\(--gt-admin-(?:found|found-ink|found-fill|found-line|warn)\)/;
// Status words from globals.css the admin re-points at the amber family.
const STATUS_ALIAS = /^--(?:danger|color-danger|warning|color-warning|v2-bad|v2-warn)$/;

/**
 * Every place CSS uses an amber token outside a finding, danger or warning:
 * the rule's selector must say so (admin-hue.js FINDING_SELECTOR_RE), or the
 * declaration must be one of the status-word aliases.
 */
function amberMisuse(css) {
  const bad = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1].trim();
    for (const decl of m[2].split(';')) {
      const at = decl.indexOf(':');
      if (at === -1) continue;
      const prop = decl.slice(0, at).trim();
      if (!AMBER_USE.test(decl.slice(at + 1))) continue;
      if (STATUS_ALIAS.test(prop)) continue;
      if (!hue.FINDING_SELECTOR_RE.test(selector)) bad.push(`${selector} { ${prop} }`);
    }
  }
  return bad;
}

describe('the colour law (website/app/lib/admin-hue.js)', () => {
  it('parses hex and rgb() forms, and refuses what it cannot read', () => {
    assert.deepEqual(hue.parseColor('#fff'), { r: 1, g: 1, b: 1, a: 1 });
    assert.equal(hue.parseColor('#0f766e80').a.toFixed(2), '0.50');
    assert.deepEqual(hue.parseColor('rgb(255, 0, 0)'), { r: 1, g: 0, b: 0, a: 1 });
    assert.equal(hue.parseColor('rgb(255 0 0 / 0.5)').a, 0.5);
    assert.equal(hue.parseColor('rgba(100%, 0%, 0%, 1)').r, 1);
    assert.equal(hue.parseColor('rgba(255,255,255,.045)').a, 0.045);
    for (const bad of ['red', 'var(--x)', 'oklch(0.6 0.2 30)', '#12', 'rgb(1,2)', '', null]) {
      assert.equal(hue.parseColor(bad), null, `must not guess at ${bad}`);
    }
  });

  it('band edges: amber 0–65 and 330–360 are banned, 66–329 are not; green is 75–190', () => {
    for (const h of [0, 30, 65, 330, 345, 360]) assert.equal(hue.isBannedHue(h), true, `${h}`);
    for (const h of [65.5, 66, 120, 175, 214, 329]) assert.equal(hue.isBannedHue(h), false, `${h}`);
    for (const h of [75, 120, 175, 190]) assert.equal(hue.isGreenHue(h), true, `${h}`);
    for (const h of [30, 74, 191, 214, 222]) assert.equal(hue.isGreenHue(h), false, `${h}`);
  });

  it('POSITIVE CONTROL: the amber the design names, and the colours that used to ship, are in the amber band', () => {
    const amber = {
      'found #F08A3C': '#f08a3c',
      'found-ink #F5A562': '#f5a562',
      'warn #E3B341': '#e3b341',
      'found-fill 8%': 'rgba(240, 138, 60, 0.08)',
      'old danger #dc2626': '#dc2626',
      'old warning #b45309': '#b45309',
      'red-500': '#ef4444',
      'yellow-400': '#facc15',
      'pink-800 (336°)': '#9d174d',
    };
    for (const [name, c] of Object.entries(amber)) assert.equal(hue.breaksHueLaw(c), true, name);
  });

  it('NEGATIVE CONTROL: the navy ground, the inks, both blues, sky and transparency are outside both bands', () => {
    const fine = ['#03081a', '#04102e', '#06153a', '#f2f6ff', '#b4c2e0', '#8e9bba', '#2463eb', '#3d74f5', '#9dbbff', '#ffffff', 'rgba(255, 255, 255, 0.045)', 'rgba(61, 116, 245, 0.2)', 'rgba(240, 138, 60, 0)'];
    for (const c of fine) {
      assert.equal(hue.breaksHueLaw(c), false, `${c} amber`);
      assert.equal(hue.isGreen(c), false, `${c} green`);
    }
    assert.equal(hue.breaksHueLaw('not a colour'), null, 'unreadable is null, never a pass');
    assert.equal(hue.isGreen('not a colour'), null);
  });

  it('POSITIVE CONTROL: the green and teal that used to ship are caught', () => {
    for (const c of ['#2dd4bf', '#0f766e', '#059669', '#34d399', 'rgba(5, 150, 105, 0.4)']) assert.equal(hue.isGreen(c), true, c);
  });

  it('source matcher: token-bounded utilities with variants and opacity, and warm literals only', () => {
    const src = 'a text-red-600 hover:bg-amber-500/40 border-l-red-500 bored-500 text-red-600x text-reddish-500 #0f766e #dc2626 #3d74f5';
    const { utilities, literals } = hue.findHueBreaches(src);
    assert.deepEqual(utilities, ['text-red-600', 'hover:bg-amber-500/40', 'border-l-red-500']);
    assert.deepEqual(literals, ['#dc2626']);
  });

  it('glyphs: colour-font pictographs count (with or without a variation selector); the severity marks do not', () => {
    // POSITIVE CONTROL — the glyphs the reviewer measured painting red/pink on
    // /admin (❌ 522/522 warm pixels, 🧠 258/631), plus a text-default ⚠ and ☢
    // that fall back to a colour-emoji face when the text font lacks them.
    const warm = '❌ 🧠 ⚡ 🎉 💡 📋 🔄 ✅ ⚠️ ⚠ ☢ ⏱ ▶';
    assert.deepEqual(hue.findHueBreaches(warm).glyphs, ['❌', '🧠', '⚡', '🎉', '💡', '📋', '🔄', '✅', '⚠️', '⚠', '☢', '⏱', '▶']);
    // NEGATIVE CONTROL — the design-law marks and plain typography paint in
    // the CSS text colour, which the browser walk already measures.
    assert.deepEqual(hue.findHueBreaches('■ ◆ ◐ ○ ● ◌ ✓ ✗ · … – — → ←').glyphs, []);
  });

  it('contrast is WCAG 2.x, composites glass over its ground, and refuses unreadable input', () => {
    assert.equal(hue.contrastRatio('#000000', '#ffffff').toFixed(1), '21.0');
    assert.equal(hue.contrastRatio('#ffffff', '#ffffff'), 1);
    assert.equal(hue.contrastRatio('teal', '#ffffff'), null);
    const lifted = hue.compositeOver('rgba(255, 255, 255, 0.5)', '#000000');
    assert.ok(Math.abs(lifted.r - 0.5) < 1e-9 && lifted.a === 1);
    assert.equal(hue.compositeOver('nope', '#000000'), null);
  });
});

describe('DESIGN.md is the one definition of the palette', () => {
  it('the parser reads both colour tables (control: the real file)', () => {
    assert.equal(Object.keys(DESIGN.dark).length, 19, 'dark-surface rows in DESIGN.md section 2');
    assert.equal(DESIGN.dark['--navy-0'], '#03081A');
    assert.equal(DESIGN.dark['--found-line'], 'rgba(240,138,60,.3)', 'a two-name row keeps its values in order');
    assert.equal(DESIGN.light['--paper'], '#FFFFFF');
  });

  it('a table that is missing, empty or ragged throws instead of reading as a match', () => {
    assert.throws(() => hue.parseDesignTokens('# nothing'), /no "### Dark surfaces/);
    assert.throws(() => hue.parseDesignTokens('### Dark surfaces (every page)\n\nno rows\n### Light bands (public marketing pages only)\n| `--a` | `#fff` | x |\n'), /no token rows/);
    assert.throws(
      () => hue.parseDesignTokens('### Dark surfaces (every page)\n| `--a` / `--b` | `#fff` | x |\n### Light bands (public marketing pages only)\n| `--a` | `#fff` | x |\n'),
      /2 names and 1 values/,
    );
  });
});

describe('token contract (website/app/admin/tokens.css)', () => {
  it('the admin palette equals DESIGN.md section 2 "Dark surfaces", token for token', () => {
    assert.ok(Object.keys(ROOT_TOKENS).length > 40, 'anti-vacuity: the :root block was read');
    for (const [name, value] of Object.entries(DESIGN.dark)) {
      const mine = ROOT_TOKENS[hue.adminTokenName(name)];
      assert.ok(mine, `${hue.adminTokenName(name)} is missing from tokens.css`);
      assert.ok(sameColour(mine, value), `${hue.adminTokenName(name)}: tokens.css has ${mine}, DESIGN.md has ${value}`);
    }
    assert.doesNotMatch(tokensCss, /prefers-color-scheme|data-theme/, 'no second theme block: the OS preference cannot change the palette');
  });

  it('control: a drifted value is caught by the same comparison', () => {
    assert.equal(sameColour('#03081a', '#03081A'), true);
    assert.equal(sameColour('rgba(255, 255, 255, 0.045)', 'rgba(255,255,255,.045)'), true);
    assert.equal(sameColour('#03081b', '#03081A'), false);
    assert.equal(sameColour('rgba(255, 255, 255, 0.05)', 'rgba(255,255,255,.045)'), false);
  });

  it('there is ONE palette and it is dark: no light block, no theme switch, no media query on the scheme', () => {
    assert.equal((tokensCss.match(/^:root \{/gm) || []).length, 1, 'one :root block');
    for (const file of adminSources().filter(notConsole)) {
      const src = read(file);
      assert.doesNotMatch(src, /data-theme/, `${rel(file)} must not switch on data-theme`);
      assert.doesNotMatch(src, /prefers-color-scheme/, `${rel(file)} must not branch on the OS scheme`);
      assert.doesNotMatch(src, /gatetest-admin-theme/, `${rel(file)} must not read the retired theme key`);
      assert.doesNotMatch(src, /--gt-admin-color-scheme/, `${rel(file)} still names the retired scheme token`);
    }
    assert.match(tokensCss, /\.gt-admin-scope \{[^}]*color-scheme:\s*dark;/);
    assert.doesNotMatch(tokensCss, /color-scheme:\s*light/);
  });

  it('every derived and legacy token is outside the green band, and amber is carried only by the amber tokens', () => {
    const amberNames = new Set(hue.AMBER_TOKENS.map((n) => `--gt-admin-${n}`));
    let literals = 0;
    for (const [name, value] of Object.entries(ROOT_TOKENS)) {
      for (const lit of value.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) || []) {
        literals++;
        assert.equal(hue.isGreen(lit), false, `${name}: ${lit} is green — there is no green, passed is blue`);
        if (!amberNames.has(name)) assert.equal(hue.breaksHueLaw(lit), false, `${name}: ${lit} is amber outside the amber tokens`);
      }
    }
    assert.ok(literals > 20, 'anti-vacuity: the palette literals were read');
    for (const name of amberNames) {
      assert.equal(hue.breaksHueLaw(ROOT_TOKENS[name]), true, `${name} should be the amber it is named for`);
    }
  });

  it('text and marks meet contrast on the navy ground and on a glass panel (DESIGN.md section 2)', () => {
    const ground = token('navy-0');
    const panel = hue.compositeOver(token('panel'), token('navy-1'));
    const hover = hue.compositeOver(token('hover'), token('navy-1'));
    const ratio = (fg, bg) => hue.contrastRatio(hue.compositeOver(fg, bg) || fg, bg);
    for (const [label, bg] of [['navy-0', ground], ['panel', panel], ['hover', hover]]) {
      assert.ok(ratio(token('ink'), bg) >= 7, `ink on ${label}`);
      assert.ok(ratio(token('ink-2'), bg) >= 7, `ink-2 on ${label}`);
      assert.ok(ratio(token('ink-3'), bg) >= 4.5, `ink-3 on ${label}`);
      assert.ok(ratio(token('found-ink'), bg) >= 4.5, `found-ink on ${label}`);
      assert.ok(ratio(token('sky'), bg) >= 4.5, `sky on ${label}`);
      assert.ok(ratio(token('warn'), bg) >= 4.5, `warn on ${label}`);
    }
    for (const mark of ['blue-mark', 'found', 'warn']) {
      assert.ok(hue.contrastRatio(token(mark), ground) >= 3, `${mark} mark on navy-0`);
    }
    // The pairs the shell paints: current nav, primary button, filled danger, badges.
    const sel = hue.compositeOver(token('sel'), token('navy-1'));
    assert.ok(hue.contrastRatio(token('white'), sel) >= 7, 'white on the current-nav tint');
    assert.ok(hue.contrastRatio(token('navy-2'), token('white')) >= 7, 'primary button text on its white fill');
    assert.ok(hue.contrastRatio(token('navy-0'), token('sky')) >= 4.5, 'accent-fg on sky');
    assert.ok(hue.contrastRatio(token('navy-0'), token('found')) >= 4.5, 'navy text on a solid found fill');
    assert.ok(hue.contrastRatio(token('navy-0'), token('warn')) >= 4.5, 'navy text on a solid warn fill');
    const foundFill = hue.compositeOver(token('found-fill'), token('navy-1'));
    assert.ok(hue.contrastRatio(token('found-ink'), foundFill) >= 4.5, 'found-ink on found-fill');
    assert.ok(hue.contrastRatio(token('sky'), sel) >= 4.5, 'sky on the selected tint (ok badge)');
  });

  it('control: the contrast comparison fails a known-bad pair', () => {
    assert.ok(hue.contrastRatio('#8e9bba', '#9dbbff') < 2, 'ink-3 on sky is far under 4.5');
    assert.ok(hue.contrastRatio(token('ink-3'), token('navy-0')) > 4.5);
  });

  it('no success / warning / danger / sidebar token is defined or used under --gt-admin-: states are marks and words', () => {
    const offenders = [];
    for (const file of adminSources()) {
      for (const m of read(file).matchAll(/--gt-admin-(?:success|warning|danger|sidebar-[a-z-]+)\b/g)) offenders.push(`${rel(file)}: ${m[0]}`);
    }
    assert.deepEqual(offenders, []);
  });

  it('the site-wide status words are re-pointed: danger is a finding, warning is warn, success is blue', () => {
    const scope = tokensCss.match(/\.gt-admin-scope \{([^}]*)\}/)[1];
    const decls = parseDecls(scope);
    assert.equal(decls['--danger'], 'var(--gt-admin-found-ink)');
    assert.equal(decls['--color-danger'], 'var(--gt-admin-found-ink)');
    assert.equal(decls['--warning'], 'var(--gt-admin-warn)');
    assert.equal(decls['--color-warning'], 'var(--gt-admin-warn)');
    assert.equal(decls['--success'], 'var(--gt-admin-blue-mark)');
    assert.equal(decls['--color-success'], 'var(--gt-admin-blue-mark)');
  });

  it('legacy names are single var() aliases of a canonical token, never values', () => {
    const legacy = ['bg', 'surface', 'surface-2', 'line-strong', 'ink-1', 'ink-off', 'accent', 'accent-soft', 'accent-fg', 'accent-hover', 'shadow-md', 'bg-alt', 'fg', 'fg-secondary', 'muted', 'border', 'border-strong', 'radius-sm', 'radius-md', 'radius-lg'];
    for (const name of legacy) {
      const defs = [...tokensCss.matchAll(new RegExp(`--gt-admin-${name}:\\s*([^;]+);`, 'g'))];
      assert.equal(defs.length, 1, `--gt-admin-${name} defined ${defs.length} times`);
      assert.match(defs[0][1], /^var\(--gt-admin-[a-z0-9-]+\)$/, `--gt-admin-${name} must alias a token`);
    }
    assert.equal(ROOT_TOKENS['--gt-admin-accent'], 'var(--gt-admin-sky)', 'the accent is sky, never an amber token');
  });

  it('the shell follows DESIGN.md: navy gradient canvas, translucent rail and top bar, glass panels, pill badges', () => {
    const rule = (css, sel) => {
      const m = css.match(new RegExp(`${sel.replace(/[.[\]()]/g, '\\$&')} \\{([^}]*)\\}`));
      assert.ok(m, `${sel} rule missing`);
      return m[1];
    };
    assert.match(rule(adminCss, '.gt-admin-root'), /linear-gradient\(180deg, var\(--gt-admin-navy-0\)[^;]*var\(--gt-admin-navy-1\)/);
    assert.match(rule(adminCss, '.gt-admin-sidebar'), /background:\s*var\(--gt-admin-rail\)/);
    assert.match(rule(adminCss, '.gt-admin-topbar'), /background:\s*var\(--gt-admin-bar\)/);
    assert.match(rule(adminCss, '.gt-admin-topbar'), /backdrop-filter:\s*blur\(/);
    assert.match(rule(adminCss, '.gt-admin-nav-link[aria-current="page"]'), /background:\s*var\(--gt-admin-sel\)/);
    assert.match(rule(adminCss, '.gt-admin-nav-link[aria-current="page"]'), /color:\s*var\(--gt-admin-white\)/);
    for (const panel of ['.gt-admin-card', '.gt-admin-liveops']) {
      const body = rule(adminCss, panel);
      assert.match(body, /background:\s*var\(--gt-admin-panel\)/, panel);
      assert.match(body, /border:\s*1px solid var\(--gt-admin-panel-line\)/, panel);
      assert.match(body, /border-radius:\s*var\(--gt-admin-radius-panel\)/, panel);
      assert.match(body, /box-shadow:\s*var\(--gt-admin-glass-shadow\)/, panel);
      assert.match(body, /backdrop-filter:\s*blur\(/, panel);
    }
    assert.match(rule(adminCss, '.gt-admin-badge'), /border-radius:\s*var\(--gt-admin-radius-pill\)/);
    // The tile grid is a figure row: ruled, no fill and no box per figure.
    const tile = rule(adminCss, '.gt-admin-ops-tile');
    assert.match(tile, /background:\s*none/);
    assert.match(tile, /border-top:\s*1px solid var\(--gt-admin-line-2\)/);
    assert.match(tile, /border-radius:\s*0/);
    // The rail is a horizontal strip below 760px.
    assert.match(adminCss, /@media \(max-width: 760px\) \{[\s\S]*\.gt-admin-sidebar \{[^}]*flex-direction:\s*row/);
  });

  it('the dots draw state by shape: passed circle, found square, warning diamond, not checked ring', () => {
    assert.match(adminCss, /\.gt-admin-dot\.ok \{[^}]*background:\s*var\(--gt-admin-blue-mark\)/);
    assert.match(adminCss, /\.gt-admin-dot\.bad \{[^}]*background:\s*var\(--gt-admin-found\)[^}]*border-radius:\s*2px/);
    assert.match(adminCss, /\.gt-admin-dot\.warn \{[^}]*background:\s*var\(--gt-admin-warn\)[^}]*rotate\(45deg\)/);
    assert.match(adminCss, /\.gt-admin-dot \{[^}]*background:\s*transparent;[^}]*border:\s*1\.5px solid var\(--gt-admin-ink-3\)/);
  });

  it('no primary button sets its own colour inline (an inline style beats the token rule and could paint ink on ink)', () => {
    // Reviewer, PR #991: Forensic Scan kept style={{ background: "#111827" }},
    // so its label sat on #111827 at 1.18:1. Five buttons did it.
    const tagsWith = (src, needle) => {
      const out = [];
      for (let at = src.indexOf(needle); at !== -1; at = src.indexOf(needle, at + 1)) {
        const open = src.lastIndexOf('<', at);
        let depth = 0;
        let end = open;
        for (; end < src.length; end++) {
          const ch = src[end];
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
          else if (ch === '>' && depth === 0) break;
        }
        out.push(src.slice(open, end + 1));
      }
      return out;
    };
    const inlineColour = /style=\{\{[^}]*\b(?:background(?:Color)?|color)\s*:/;
    // POSITIVE CONTROL: the shape that shipped is caught; NEGATIVE: a plain one is not.
    const shipped = '<button\n onClick={() => run()}\n className="btn-primary px-6"\n style={{ background: "#111827" }}\n>';
    assert.equal(tagsWith(shipped, 'btn-primary').filter((t) => inlineColour.test(t)).length, 1);
    assert.equal(tagsWith('<button onClick={() => run()} className="btn-primary">', 'btn-primary').filter((t) => inlineColour.test(t)).length, 0);

    const offenders = [];
    let seen = 0;
    for (const file of scanned().filter((f) => /\.[jt]sx$/.test(f))) {
      for (const tag of tagsWith(read(file), 'btn-primary')) {
        seen++;
        if (inlineColour.test(tag)) offenders.push(`${rel(file)}: ${tag.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    }
    assert.ok(seen > 10, `anti-vacuity: only ${seen} primary buttons found`);
    assert.deepEqual(offenders, [], 'drop the inline background/color — .gt-admin-scope .btn-primary is the one definition');
  });

  it('primary buttons are white pills with navy-2 text, never the accent, blue-as-text or amber', () => {
    const body = (css, sel) => css.match(new RegExp(`${sel.replace(/[.[\]()]/g, '\\$&')} \\{([^}]*)\\}`))[1];
    for (const sel of ['.gt-admin-scope .btn-primary', '.gt-admin-btn-primary']) {
      const rule = body(tokensCss, sel);
      assert.match(rule, /background:\s*var\(--gt-admin-white\)/, sel);
      assert.match(rule, /color:\s*var\(--gt-admin-navy-2\)/, sel);
      assert.doesNotMatch(rule, /accent|sky|found|warn|blue/, `${sel} must not borrow a colour role`);
    }
    // The secrets panel's own primary button follows the same rule, through tokens.
    const secrets = rel => read(ADMIN, ...rel.split('/'));
    const gs = body(secrets('secrets/secrets.css'), '.gs-btn.primary');
    assert.match(gs, /background:\s*var\(--gt-admin-white\)/);
    assert.match(gs, /color:\s*var\(--gt-admin-navy-2\)/);
    assert.doesNotMatch(gs, /accent|sky|found|warn|blue/);
    assert.match(body(secrets('secrets/secrets.css'), '.gs-btn'), /border-radius:\s*var\(--gt-admin-radius-pill\)/);
    // Passed marks are the blue mark, not the accent alias (DESIGN.md: blue means passed).
    assert.match(secrets('_ui/primitives.css'), /\.gt-mk\[data-mark="pass"\] \{ color: var\(--gt-admin-blue-mark\); \}/);
    assert.match(secrets('secrets/secrets.css'), /\.gs-mark\.dot\.accent \{ background: var\(--gt-admin-blue-mark\); \}/);
    assert.match(body(tokensCss, '.gt-admin-scope .btn-primary'), /border-radius:\s*var\(--gt-admin-radius-pill\)/);
    assert.match(body(tokensCss, '.gt-admin-btn'), /border-radius:\s*var\(--gt-admin-radius-pill\)/);
  });
});

describe('amber means a finding and nothing else', () => {
  const css = adminSources().filter((f) => f.endsWith('.css') && notConsole(f));

  it('POSITIVE CONTROL: amber on accent, nav, focus, a primary button, a link hover or an accent token is caught', () => {
    const planted = [
      '.gt-admin-nav-link[aria-current="page"] { background: var(--gt-admin-found-fill); }',
      '.gt-admin-scope :focus-visible { outline: 2px solid var(--gt-admin-found); }',
      '.gt-admin-btn-primary { background: var(--gt-admin-found); }',
      '.gt-admin-scope .btn-primary { background: var(--gt-admin-warn); }',
      'a:hover { color: var(--gt-admin-found-ink); }',
      '.gt-admin-scope { --accent: var(--gt-admin-found); }',
      '.gt-admin-badge.ok { color: var(--gt-admin-found-ink); } .gt-admin-link { color: var(--gt-admin-warn); }',
      '.gt-mk[data-mark="pass"] { color: var(--gt-admin-found); }',
      '.gs-btn.primary { background: var(--gt-admin-found); }',
    ].join('\n');
    assert.deepEqual(amberMisuse(planted), [
      '.gt-admin-nav-link[aria-current="page"] { background }',
      '.gt-admin-scope :focus-visible { outline }',
      '.gt-admin-btn-primary { background }',
      '.gt-admin-scope .btn-primary { background }',
      'a:hover { color }',
      '.gt-admin-scope { --accent }',
      '.gt-admin-badge.ok { color }',
      '.gt-admin-link { color }',
      '.gt-mk[data-mark="pass"] { color }',
      '.gs-btn.primary { background }',
    ]);
  });

  it('NEGATIVE CONTROL: amber under a finding, danger or warning selector, and the status-word aliases, are allowed', () => {
    const fine = [
      '.gt-admin-badge.bad { color: var(--gt-admin-found-ink); background: var(--gt-admin-found-fill); }',
      '.gt-admin-dot.warn { background: var(--gt-admin-warn); }',
      '.gt-admin-ops-tile[data-state="fail"] .gt-admin-ops-value { color: var(--gt-admin-found-ink); }',
      '.gt-admin-callout { border-left: 2px solid var(--gt-admin-found); }',
      '.gt-admin-scope :is(.bg-red-50, .bg-rose-50) { background-color: var(--gt-admin-found-fill); }',
      '.gt-admin-scope .hover\\:text-red-600:hover { color: var(--gt-admin-found-ink); }',
      '.gt-admin-scope { --danger: var(--gt-admin-found-ink); --warning: var(--gt-admin-warn); --v2-bad: var(--gt-admin-found-ink); }',
      '.gt-mk[data-mark="blocker"], .gt-mk[data-mark="high"] { color: var(--gt-admin-found); } .gt-mk[data-mark="medium"] { color: var(--gt-admin-warn); }',
      '.gt-fail { border-left: 2px solid var(--gt-admin-found); background: var(--gt-admin-found-fill); }',
      '.gt-stat[data-state="failed"] { box-shadow: inset 2px 0 0 var(--gt-admin-found); }',
      '.gt-verdict[data-verdict="read-failed"] { box-shadow: inset 2px 0 0 var(--gt-admin-found); }',
      '.gs-error { border-left: 3px solid var(--gt-admin-found); }',
    ].join('\n');
    assert.deepEqual(amberMisuse(fine), []);
  });

  it('the real admin stylesheets use amber only for findings, dangers and warnings', () => {
    assert.ok(css.length >= 4, `anti-vacuity: only ${css.length} admin stylesheets scanned`);
    const used = css.map((f) => read(f)).join('\n');
    assert.ok(AMBER_USE.test(used), 'anti-vacuity: the amber tokens are used somewhere');
    const bad = css.flatMap((f) => amberMisuse(read(f)).map((b) => `${rel(f)}: ${b}`));
    assert.deepEqual(bad, [], 'amber is never an accent, a hover, nav, focus or a primary button');
  });

  it('no admin script or component paints an amber token inline', () => {
    const inline = adminSources()
      .filter((f) => notConsole(f) && !f.endsWith('.css'))
      .filter((f) => /--gt-admin-(?:found|warn)/.test(read(f)))
      .map(rel);
    assert.deepEqual(inline, [], 'put the colour in a stylesheet rule under a finding selector');
  });
});

describe('source ratchet over website/app/admin', () => {
  const counts = Object.fromEntries(
    scanned()
      .map((f) => {
        const { utilities, literals, glyphs } = hue.findHueBreaches(read(f));
        return [rel(f), utilities.length + literals.length + glyphs.length];
      })
      .filter(([, n]) => n > 0),
  );

  it('anti-vacuity: the scan sees the admin tree', () => {
    assert.ok(scanned().length > 40, `only ${scanned().length} admin files scanned`);
  });

  it('no file gains a warm utility or literal', () => {
    const grew = Object.entries(counts)
      .filter(([file, n]) => n > (RATCHET[file] || 0))
      .map(([file, n]) => `${file}: ${n} (pinned ${RATCHET[file] || 0})`);
    assert.deepEqual(grew, [], 'new warm hue in the admin — use a token and a mark, never a hand-picked colour');
  });

  it('the pin follows every fix down (lower RATCHET when a file improves)', () => {
    const stale = Object.entries(RATCHET)
      .filter(([file, pinned]) => (counts[file] || 0) < pinned)
      .map(([file, pinned]) => `${file}: now ${counts[file] || 0}, pinned ${pinned}`);
    assert.deepEqual(stale, []);
  });

  it('no pictographic glyph anywhere in the admin — zero, not pinned (their colour is the font, not CSS)', () => {
    // Measured on this branch before the fix: 25 across 10 files (❌ ✅ ⚠️ 🧠 ⚡
    // 🎉 💡 📋 🔄 ☢ ⏱ ▶). A per-file pin alone would let a glyph in where a
    // utility left, so glyphs carry their own zero.
    const found = scanned().flatMap((f) => hue.findHueBreaches(read(f)).glyphs.map((g) => `${rel(f)}: ${g}`));
    assert.deepEqual(found, [], 'use a design-law mark (■ ◆ ◐ ○ ● ◌) or a word, never an emoji');
  });

  it('hn-launch (the orange page) is token-native and stays at zero', () => {
    assert.equal(counts['hn-launch/page.tsx'] || 0, 0);
    assert.doesNotMatch(read(ADMIN, 'hn-launch', 'page.tsx'), /background:\s*"#/);
  });
});

describe('legacy warm utilities (tokens.css "Legacy warm utilities, mapped to the finding tokens")', () => {
  const selectorFor = (u) => `.${u.replace(/[:/]/g, (c) => `\\${c}`)}`;
  const used = new Set(scanned().flatMap((f) => hue.findHueBreaches(read(f)).utilities));
  const start = tokensCss.indexOf('Legacy warm utilities, mapped to the finding tokens');
  const mapping = tokensCss.slice(start, tokensCss.indexOf('Buttons and callouts'));

  it('anti-vacuity: the mapping block was found', () => {
    assert.ok(start > 0 && mapping.length > 500);
  });

  it('every warm utility still used in the admin is mapped', () => {
    const unmapped = [...used].filter((u) => !new RegExp(`${selectorFor(u).replace(/[.\\/]/g, '\\$&')}(?![\\w-])`).test(mapping));
    assert.deepEqual(unmapped, [], 'add these to the mapping (or remove them from the tab)');
  });

  it('a mapping nothing uses is deleted, so the block shrinks with the ratchet', () => {
    const mapped = [...mapping.matchAll(/\.((?:hover\\:)?(?:text|bg|border(?:-l)?|from|to|shadow|ring)-(?:red|orange|amber|yellow|rose|pink)-\d+(?:\\\/\d+)?)(?![\w-])/g)]
      .map((m) => m[1].replace(/\\/g, ''));
    assert.ok(mapped.length > 0, 'control: the parser must see the mappings');
    assert.deepEqual(mapped.filter((u) => !used.has(u)), []);
  });

  it('every mapping lands on the finding family (or navy ink on a solid fill), never on ink, blue or a hand-picked colour', () => {
    const rules = [...mapping.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /-(?:red|orange|amber|yellow|rose|pink)-/.test(m[1]));
    assert.ok(rules.length >= 8, `control: only ${rules.length} mapping rules parsed`);
    for (const [, selector, body] of rules) {
      for (const d of body.split(';')) {
        const m = d.match(/^\s*(color|background-color|border-color|border-left-color|--tw-ring-color)\s*:\s*(.+)$/);
        if (!m) continue;
        const ok = /^var\(--gt-admin-(?:found|found-ink|found-fill|found-line|warn)\)$/.test(m[2].trim()) || (m[1] === 'color' && m[2].trim() === 'var(--gt-admin-navy-0)');
        assert.ok(ok, `${selector.trim().slice(0, 60)}: ${m[1]}: ${m[2]}`);
      }
    }
  });
});

describe('Schibsted Grotesk and Geist Mono self-hosted; the theme toggle is gone', () => {
  const layout = read(ADMIN, 'layout.tsx');

  it('admin/layout.tsx loads Schibsted Grotesk and Geist Mono with next/font/local onto the admin scope', () => {
    assert.match(layout, /from "next\/font\/local"/);
    for (const file of ['schibsted-grotesk-latin-400-600.woff2', 'geist-mono-latin.woff2']) {
      assert.match(layout, new RegExp(`public/fonts/${file.replace(/\./g, '\\.')}`));
      assert.ok(fs.statSync(path.join(FONTS, file)).size > 10_000, `${file} missing or empty`);
    }
    assert.equal(fs.readFileSync(path.join(FONTS, 'schibsted-grotesk-latin-400-600.woff2')).subarray(0, 4).toString('latin1'), 'wOF2', 'a real woff2');
    assert.match(layout, /weight: "400 600"/, 'DESIGN.md section 3: weights 400, 500 and 600 only');
    assert.match(layout, /gt-admin-scope \$\{schibsted\.variable\} \$\{geistMono\.variable\}/);
    assert.match(tokensCss, /\.gt-admin-scope \{[^}]*--gt-admin-sans:\s*var\(--gt-admin-font-schibsted, system-ui\), system-ui, -apple-system, "Segoe UI", sans-serif;/);
    assert.match(tokensCss, /\.gt-admin-scope \{[^}]*--gt-admin-mono:\s*var\(--gt-admin-font-geist-mono, ui-monospace\), ui-monospace, SFMono-Regular, Menlo, monospace;/);
    assert.match(fs.readFileSync(path.join(FONTS, 'schibsted-grotesk-OFL.txt'), 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/);
  });

  it('Geist sans stays declared only for the flagged console, and is never preloaded for the admin', () => {
    const geist = layout.match(/const geist = localFont\(\{([\s\S]*?)\}\);/);
    assert.ok(geist, 'the console still reads --gt-admin-font-geist (admin/(console)/_ui/ui.css)');
    assert.match(geist[1], /preload:\s*false/);
    assert.match(read(ADMIN, '(console)', '_ui', 'ui.css'), /--gt-admin-font-geist\b/, 'if the console no longer reads it, delete the loader and the file');
  });

  it('the admin text stack is not Geist: the shell, the tokens and the scope name Schibsted Grotesk only', () => {
    assert.doesNotMatch(tokensCss, /--gt-admin-sans:[^;]*geist(?!-mono)/i);
    assert.match(tokensCss, /--gt-admin-sans:[^;]*schibsted/);
  });

  it('the System / White / Black toggle, its pre-paint script and its storage key are gone', () => {
    assert.equal(fs.existsSync(path.join(ADMIN, 'ThemeToggle.tsx')), false, 'ThemeToggle.tsx must be deleted, not left as dead code');
    for (const file of ['layout.tsx', 'AdminShell.tsx']) {
      const src = read(ADMIN, file);
      assert.doesNotMatch(src, /ThemeToggle|theme-script|getAdminThemeScript|x-nonce|localStorage|radiogroup/, `${file} still wires the retired toggle`);
    }
    assert.doesNotMatch(layout, /dangerouslySetInnerHTML/);
    assert.doesNotMatch(adminCss, /gt-theme-toggle/);
  });

  // Nothing of the retired theme machinery survives anywhere in website/: the
  // names were deleted with the toggle, and a reader that comes back fails here.
  it('the retired theme names (toggle, storage key, script, palette pair) appear nowhere under website/', () => {
    assert.equal(fs.existsSync(path.join(ADMIN, 'theme-script.ts')), false, 'theme-script.ts is deleted');
    const WEBSITE = path.join(ROOT, 'website');
    const walkWebsite = (dir, out = []) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.next', '__screens__'].includes(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkWebsite(full, out);
        else if (/\.(tsx?|jsx?|mjs|css)$/.test(e.name)) out.push(full);
      }
      return out;
    };
    const RETIRED = /gatetest-admin-theme|ADMIN_THEME_STORAGE_KEY|ADMIN_THEME_TOKENS|getAdminThemeScript|admin\/theme-script|readStoredAdminTheme|applyAdminTheme/;
    const files = walkWebsite(WEBSITE);
    assert.ok(files.length > 500, 'anti-vacuity: the website tree was walked');
    const hits = files.filter((f) => RETIRED.test(read(f))).map((f) => path.relative(WEBSITE, f));
    // The one allowed mention: admin-tokens.spec.ts plants the retired key to prove it is inert.
    assert.deepEqual(hits.filter((f) => f !== 'e2e/admin-tokens.spec.ts'), []);
  });
});
