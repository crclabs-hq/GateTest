'use strict';

// ADMIN COLOUR LAW — the admin's tokens, type and amber rule, pinned to DESIGN.md.
//
// History: admin PR #1 (docs/admin-audit/05-synthesis.md §2) pinned a White /
// Black pair with a teal accent and "no warm hue anywhere". Craig accepted a
// new direction on 2026-11-16 (DESIGN.md): the admin is DARK ONLY, deep
// navy, glass panels that catch light (the glossy finish, DESIGN.md as
// rewritten the same evening), Schibsted Grotesk. Amber now has exactly one
// job — it marks a finding — and "passed" is blue. This file replaces the
// old law with the new one (DESIGN.md section 9: rewritten, never deleted).
//
// What this file pins:
//   1. the colour law itself (website/app/lib/admin-hue.js — the one
//      definition the browser walk in website/e2e/admin-tokens.spec.ts also
//      imports), and the DESIGN.md table parser;
//   2. the token contract in website/app/admin/tokens.css: its palette EQUALS
//      DESIGN.md's "Grounds and text" table (parsed from that file, so there
//      is one definition) and its section 4 recipes, one palette only, legacy names as pure aliases, WCAG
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
const { selectFiles } = require('./helpers/repo-files');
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
  'tabs/KeysTab.tsx': 4,
  'tabs/NuclearFixSnippets.tsx': 3,
  'tabs/PlatformSiblings.tsx': 10,
  'tabs/PlatformsTab.tsx': 4,
  'tabs/ScansTab.tsx': 4,
  'tabs/ServerScanTab.tsx': 13,
  'tabs/WatchdogBriefing.tsx': 7,
  'tabs/WatchdogTab.tsx': 11,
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
  it('the parser reads the palette table (control: the real file)', () => {
    assert.equal(Object.keys(DESIGN.dark).length, 12, 'palette rows the admin keeps, DESIGN.md section 2');
    assert.equal(DESIGN.dark['--navy-0'], '#030818', '--ground-admin is the admin canvas');
    assert.equal(DESIGN.dark['--navy-1'], '#040B22', '--ground');
    assert.equal(DESIGN.dark['--line'], 'rgba(255,255,255,.13)', '--rule is the hairline');
    assert.deepEqual(Object.keys(DESIGN.unused).sort(), ['--found-hot', '--ground-deep', '--mist'], 'rows the admin has no token for are named, not dropped');
  });

  it('a table that is missing, empty or ragged throws instead of reading as a match', () => {
    const heading = '### Grounds and text (every page)';
    assert.throws(() => hue.parseDesignTokens('# nothing'), /no "### Grounds and text/);
    assert.throws(() => hue.parseDesignTokens(`${heading}\n\nno rows\n## next\n`), /no token rows/);
    assert.throws(() => hue.parseDesignTokens(`${heading}\n| \`--a\` / \`--b\` | \`#fff\` | x |\n`), /2 names and 1 values/);
  });
});

describe('token contract (website/app/admin/tokens.css)', () => {
  it('the admin palette equals DESIGN.md section 2 "Grounds and text", token for token', () => {
    assert.ok(Object.keys(ROOT_TOKENS).length > 60, 'anti-vacuity: the :root block was read');
    for (const [name, value] of Object.entries(DESIGN.dark)) {
      const mine = ROOT_TOKENS[hue.adminTokenName(name)];
      assert.ok(mine, `${hue.adminTokenName(name)} is missing from tokens.css`);
      assert.ok(sameColour(mine, value), `${hue.adminTokenName(name)}: tokens.css has ${mine}, DESIGN.md has ${value}`);
    }
    assert.doesNotMatch(tokensCss, /prefers-color-scheme|data-theme/, 'no second theme block: the OS preference cannot change the palette');
  });

  // The recipes of sections 3, 4 and 8 are not in the table, so each is pinned
  // as a fragment that must appear, whitespace and leading zeros aside, in BOTH
  // DESIGN.md and tokens.css. Change one and this fails until the other follows.
  it('the glass, lacquer, lit-pill, mark and headline recipes in tokens.css are DESIGN.md\'s, fragment for fragment', () => {
    const norm = (t) => t.toLowerCase().replace(/\s+/g, '').replace(/(?<![\d])0\./g, '.');
    const design = norm(fs.readFileSync(path.join(ROOT, 'DESIGN.md'), 'utf8'));
    const mine = norm(tokensCss);
    const fragments = [
      'rgba(255,255,255,.15)0,rgba(255,255,255,.055)36%,rgba(255,255,255,.022)100%', // admin glass fill
      'blur(26px)saturate(170%)',
      '#ffffff28%,#a9c4ff100%', // headline gradient
      'rgba(255,255,255,.085),rgba(255,255,255,.02)', // rail
      'rgba(125,166,255,.5),rgba(36,99,235,.34)', // lit pill
      'rgba(157,187,255,.5)', // lit pill border
      'rgba(10,22,58,.78),rgba(3,8,26,.6)', // top bar
      '#7da6ff0,#2463eb55%,#163fae100%', // brand tile
      'inset0 1px0rgba(255,255,255,.65),inset0-3px8pxrgba(3,8,26,.35),0 14px36px-10pxrgba(61,116,245,.95)',
      'rgba(255,255,255,.16),rgba(255,255,255,.04)', // glass secondary
      'rgba(3,8,26,.5)', // text field fill
      'inset0 2px6pxrgba(0,0,0,.5),0 1px0rgba(255,255,255,.12)',
      '0 0 0 3px rgba(61,116,245,.4)'.replace(/ /g, ''), // focus ring
      'circleat32%28%,#dce8ff0,#3d74f548%,#1b3fa8100%', // the passed orb
      '0 0 10px rgba(61,116,245,.95)'.replace(/ /g, ''),
      '0 0 8px rgba(185,198,228,.45)'.replace(/ /g, ''), // the ring glow
      'rgba(61,116,245,.34)0,transparent62%', // admin ground glow
      'rgba(36,99,235,.2)0,transparent62%',
    ];
    for (const raw of fragments) {
      const f = norm(raw);
      assert.ok(design.includes(f), `DESIGN.md no longer carries ${raw}`);
      assert.ok(mine.includes(f), `tokens.css does not carry DESIGN.md's ${raw}`);
    }
    // Lacquered blue, deepened so white text is 4.5:1 on every stop (5.43, 6.09, 6.85). DESIGN.md's
    // #7da6ff top stop is 2.39:1 under the label, so tokens.css leads and the DESIGN.md row follows it
    // (reported to the owner of DESIGN.md, not edited on this branch); the old stops must not return.
    assert.ok(mine.includes(norm('#2360e4 0%, #1f58d8 48%, #1b4fcf 100%')), 'tokens.css lost the AA lacquer fill');
    assert.ok(!mine.includes(norm('#7da6ff 0%, #2f6bf0')) && !mine.includes(norm('#7da6ff 0, #2f6bf0')), 'the 2.39:1 lacquer top stop returned');
    // DESIGN.md gives these admin values in prose (".17 / .04 at 14% / 0 at 26%", ".48, .06 and -26px"), not as a literal.
    for (const raw of [
      'rgba(255,255,255,.17)0,rgba(255,255,255,.04)14%,rgba(255,255,255,0)26%',
      'inset0 1px0var(--gt-admin-panel-top),inset0-1px0var(--gt-admin-panel-foot)',
      '0 40px80px-34pxrgba(0,0,0,.85),0 0 70px-26pxrgba(61,116,245,.5)',
    ]) assert.ok(mine.includes(norm(raw)), `tokens.css lost ${raw}`);
    assert.match(design, /\.17\/\.04at14%\/0at26%/, 'DESIGN.md still gives the card sheen as .17 / .04 at 14% / 0 at 26%');
    assert.match(design, /with`\.48`,`\.06`and`-26px`/, 'DESIGN.md still gives the admin shadow as .48, .06 and -26px');
    assert.match(mine, /--gt-admin-panel-top:rgba\(255,255,255,\.48\)/);
    assert.match(mine, /--gt-admin-panel-foot:rgba\(255,255,255,\.06\)/);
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

  // DESIGN.md section 7 computes this table from the same values. The numbers
  // are pinned to two places so a token change that costs contrast fails here,
  // and the placement rules (ink-3 never on glass, amber and sky never at the
  // glow peak, only ink and white under the sheen) are what keeps the rest legal.
  it('text and marks meet contrast on the ground and on glass, and the DESIGN.md placement rules hold (section 7)', () => {
    const ground = token('navy-0');
    const white = (a) => `rgba(255, 255, 255, ${a})`;
    const lightest = hue.compositeOver(white(0.15), ground);
    const darkest = hue.compositeOver(white(0.022), ground);
    const sheen = hue.compositeOver(white(0.17), lightest);
    const peak = hue.compositeOver('rgba(61, 116, 245, 0.34)', ground);
    const peakGlass = hue.compositeOver(white(0.15), peak);
    const r = (fg, bg) => Math.round(hue.contrastRatio(token(fg), bg) * 100) / 100;
    const base = hue.parseColor(ground);
    // Exact pins, computed 2026-11-17 from the values in tokens.css.
    assert.deepEqual(['ink', 'ink-2', 'ink-3', 'found-ink', 'sky', 'warn'].map((n) => r(n, base)), [18.45, 11.66, 7.18, 9.93, 10.44, 10.26], 'on the admin ground');
    assert.deepEqual(['ink', 'ink-2', 'ink-3', 'found-ink', 'sky', 'warn'].map((n) => r(n, darkest)), [17.82, 11.26, 6.93, 9.59, 10.09, 9.91], 'on the darkest glass');
    assert.deepEqual(['ink', 'ink-2', 'ink-3', 'found-ink', 'sky', 'warn'].map((n) => r(n, lightest)), [12.66, 8, 4.93, 6.82, 7.17, 7.04], 'on the lightest plain glass');
    assert.deepEqual(['ink', 'ink-2', 'ink-3', 'found-ink', 'sky', 'warn'].map((n) => r(n, sheen)), [7.35, 4.64, 2.86, 3.95, 4.16, 4.09], 'under the sheen corner');
    assert.deepEqual(['ink', 'ink-2', 'ink-3', 'found-ink', 'sky', 'warn'].map((n) => r(n, peakGlass)), [7.75, 4.9, 3.02, 4.17, 4.39, 4.31], 'at the glow peak, no sheen');
    // The rules those numbers force.
    assert.ok(r('ink-3', base) >= 7, 'ink-3 is for the ground');
    assert.ok(r('ink-3', peakGlass) < 4.5 && r('ink-3', sheen) < 4.5, 'ink-3 fails on glass at the glow peak and under the sheen: it is never used on a plate');
    for (const n of ['ink', 'ink-2', 'found-ink', 'sky', 'warn']) assert.ok(r(n, lightest) >= 4.5, `${n} on the lightest plain glass`);
    for (const n of ['found-ink', 'sky']) assert.ok(r(n, peakGlass) < 4.5, `${n} fails at the glow peak: it is never placed over one`);
    assert.ok(r('ink', sheen) >= 7 && r('ink-2', sheen) >= 4.5, 'only ink (and white) are safe in the sheen corner; ink-2 is at the edge');
    // Marks: a flat blue-mark fails the 3:1 floor near the top of a plate, so passed is the orb, 10px or more.
    assert.ok(r('blue-mark', lightest) >= 3 && r('blue-mark', peakGlass) < 3, 'flat blue-mark fails at the glow peak: passed is never drawn flat on glass');
    for (const mark of ['found', 'warn']) assert.ok(r(mark, lightest) >= 3, `${mark} mark on the lightest plain glass`);
    // The pairs the shell paints.
    const litTop = hue.compositeOver('rgba(125, 166, 255, 0.5)', hue.compositeOver('rgba(255, 255, 255, 0.085)', ground));
    assert.ok(hue.contrastRatio(token('white'), litTop) >= 4.5, 'white on the lightest stop of the lit pill');
    assert.ok(hue.contrastRatio(token('white'), '#2f6bf0') >= 4.5, 'white on the lacquer where the label sits (mid stop)');
    assert.ok(hue.contrastRatio(token('navy-0'), token('found')) >= 4.5, 'navy text on a solid found fill');
    assert.ok(hue.contrastRatio(token('navy-0'), token('warn')) >= 4.5, 'navy text on a solid warn fill');
    const foundFill = hue.compositeOver(token('found-fill'), hue.compositeOver(white(0.055), ground));
    assert.ok(hue.contrastRatio(token('found-ink'), foundFill) >= 4.5, 'found-ink on found-fill over glass');
    const sel = hue.compositeOver(token('sel'), hue.compositeOver(white(0.055), ground));
    assert.ok(hue.contrastRatio(token('sky'), sel) >= 4.5, 'sky on the selected tint (ok badge)');
    const field = hue.compositeOver('rgba(3, 8, 26, 0.5)', lightest);
    assert.ok(hue.contrastRatio(token('ink'), field) >= 7 && hue.contrastRatio(token('ink-3'), field) >= 4.5, 'typed text and the placeholder on a field');
  });

  it('control: the same pins fail when a token loses contrast', () => {
    const lightest = hue.compositeOver('rgba(255, 255, 255, 0.15)', token('navy-0'));
    assert.equal(Math.round(hue.contrastRatio('#8e9bba', lightest) * 100) / 100, 4.93, 'the real ink-3 value reproduces its pin');
    assert.notEqual(Math.round(hue.contrastRatio('#7a86a3', lightest) * 100) / 100, 4.93, 'a dimmer ink-3 moves the number');
  });

  it('no admin rule sets small text in ink-3 inside a glass plate: ink-3 is for disabled controls, placeholders and the ground', () => {
    const uses = [];
    for (const file of adminSources().filter((f) => f.endsWith('.css') && notConsole(f))) {
      const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (/(?:^|;|\s)color:\s*var\(--gt-admin-ink-3\)/.test(m[2])) uses.push(`${rel(file)}: ${m[1].trim().replace(/\s+/g, ' ')}`);
      }
    }
    const allowed = /:disabled|::placeholder|placeholder|\[disabled\]/;
    assert.deepEqual(uses.filter((u) => !allowed.test(u)), []);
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

  it('the shell follows DESIGN.md: navy ground under blue glows, glass rail and top bar, lit active pill, glass panels, pill badges', () => {
    const rule = (css, sel) => {
      const m = css.match(new RegExp(`${sel.replace(/[.[\]()]/g, '\\$&')} \\{([^}]*)\\}`));
      assert.ok(m, `${sel} rule missing`);
      return m[1];
    };
    const root = rule(adminCss, '.gt-admin-root');
    assert.match(root, /background:\s*var\(--gt-admin-glow-a\),\s*var\(--gt-admin-glow-b\),\s*var\(--gt-admin-navy-0\)/);
    assert.doesNotMatch(root, /background-attachment/, 'a fixed ground leaves a seam below one viewport on a full-page capture');
    const rail = rule(adminCss, '.gt-admin-sidebar');
    assert.match(rail, /background:\s*var\(--gt-admin-rail\)/);
    assert.match(rail, /backdrop-filter:\s*blur\(24px\) saturate\(160%\)/);
    assert.match(rail, /border-right:\s*1px solid var\(--gt-admin-rail-line\)/);
    const bar = rule(adminCss, '.gt-admin-topbar');
    assert.match(bar, /background:\s*var\(--gt-admin-bar\)/);
    assert.match(bar, /backdrop-filter:\s*blur\(22px\) saturate\(160%\)/);
    const link = rule(adminCss, '.gt-admin-nav-link');
    assert.match(link, /min-height:\s*36px/);
    assert.match(link, /border-radius:\s*var\(--gt-admin-radius-pill\)/, 'items are pills');
    const lit = rule(adminCss, '.gt-admin-nav-link[aria-current="page"]');
    assert.match(lit, /background:\s*var\(--gt-admin-lit-fill\)/);
    assert.match(lit, /border-color:\s*var\(--gt-admin-lit-line\)/);
    assert.match(lit, /box-shadow:\s*var\(--gt-admin-lit-shadow\)/);
    assert.match(lit, /color:\s*var\(--gt-admin-white\)/);
    assert.match(rule(adminCss, '.gt-admin-brand-mark'), /background:\s*var\(--gt-admin-brand-fill\)/);
    for (const panel of ['.gt-admin-card', '.gt-admin-liveops']) {
      const body = rule(adminCss, panel);
      assert.match(body, /background:\s*var\(--gt-admin-glass\)/, panel);
      assert.match(body, /border:\s*1px solid var\(--gt-admin-panel-line\)/, panel);
      assert.match(body, /border-radius:\s*var\(--gt-admin-radius-panel\)/, panel);
      assert.match(body, /box-shadow:\s*var\(--gt-admin-glass-shadow\)/, panel);
      assert.match(body, /backdrop-filter:\s*var\(--gt-admin-blur\)/, panel);
    }
    // The page title, and only the page title, carries the headline gradient.
    const title = rule(adminCss, '.gt-admin-root .gt-admin-page h1');
    assert.match(title, /background:\s*var\(--gt-admin-g-text\)/);
    assert.match(title, /background-clip:\s*text/);
    assert.match(title, /font-size:\s*clamp\(34px, 4vw, 52px\)/);
    for (const file of adminSources().filter((f) => notConsole(f))) {
      const n = (read(file).match(/var\(--gt-admin-g-text\)/g) || []).length;
      // DESIGN.md section 3 allows the gradient on page titles AND status sentences: the Overview's
      // verdict sentence is the one status sentence, and it is the only other use. admin.css holds two page titles: the shell's
      // and the signed-out login screen's.
      const allowed = { 'admin.css': 2, 'overview/overview.css': 1 }[rel(file)] || 0;
      assert.equal(n, allowed, `${rel(file)}: the headline gradient is used on the page title and the Overview verdict sentence only`);
    }
    // The one other use: the Overview verdict's own text, and it is switched off for a verdict that is a finding.
    const overviewCss = read(ADMIN, 'overview', 'overview.css');
    const verdictText = rule(overviewCss, '.gt-ov .gt-verdict-h > span');
    assert.match(verdictText, /background:\s*var\(--gt-admin-g-text\)/);
    const foundVerdict = rule(overviewCss, '.gt-ov .gt-verdict[data-verdict="read-failed"] .gt-verdict-h > span,\n.gt-ov .gt-verdict[data-verdict="not-running"] .gt-verdict-h > span');
    assert.match(foundVerdict, /background:\s*none/);
    assert.match(foundVerdict, /color:\s*var\(--gt-admin-found-ink\)/);
    assert.match(rule(adminCss, '.gt-admin-badge'), /border-radius:\s*var\(--gt-admin-radius-pill\)/);
    // The tile grid is a figure row: ruled, no fill and no box per figure.
    const tile = rule(adminCss, '.gt-admin-ops-tile');
    assert.match(tile, /background:\s*none/);
    assert.match(tile, /border-top:\s*1px solid var\(--gt-admin-line-2\)/);
    assert.match(tile, /border-radius:\s*0/);
    // The rail is a horizontal strip below 760px.
    assert.match(adminCss, /@media \(max-width: 760px\) \{[\s\S]*\.gt-admin-sidebar \{[^}]*flex-direction:\s*row/);
  });

  it('control: the shell checks reject a matte shell (a flat rail and a plain tint are not the lit pill)', () => {
    const matteLink = '.gt-admin-nav-link[aria-current="page"] { background: var(--gt-admin-sel); color: var(--gt-admin-white); }';
    assert.doesNotMatch(matteLink, /background:\s*var\(--gt-admin-lit-fill\)/);
    assert.doesNotMatch('.gt-admin-card { background: var(--gt-admin-panel); }', /background:\s*var\(--gt-admin-glass\)/);
  });

  it('the dots draw state by shape: passed orb, found square, warning diamond, not checked ring', () => {
    assert.match(adminCss, /\.gt-admin-dot\.ok \{[^}]*background:\s*var\(--gt-admin-orb\)[^}]*box-shadow:\s*var\(--gt-admin-orb-glow\)/);
    assert.match(adminCss, /\.gt-admin-dot\.bad \{[^}]*var\(--gt-admin-found\)[^}]*border-radius:\s*2px/);
    assert.match(adminCss, /\.gt-admin-dot\.warn \{[^}]*background:\s*var\(--gt-admin-warn\)[^}]*rotate\(45deg\)/);
    assert.match(adminCss, /\.gt-admin-dot \{[^}]*width:\s*0\.625rem[^}]*background:\s*transparent;[^}]*border:\s*1\.5px solid var\(--gt-admin-ink-2\)/, 'a hollow ring, 10px');
    assert.match(adminCss, /\.gt-admin-dot\.bad \{[^}]*color-mix\(in srgb, var\(--gt-admin-found\)/, 'the lit square is built from the amber token, so amber stays in the amber tokens');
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

  it('primary buttons are lacquered blue pills with white text and a sheen, never the accent, amber or a flat white fill', () => {
    const body = (css, sel) => css.match(new RegExp(`${sel.replace(/[.[\]()]/g, '\\$&')} \\{([^}]*)\\}`))[1];
    const primary = body(tokensCss, '.gt-admin-btn-primary');
    assert.match(primary, /background:\s*var\(--gt-admin-lacquer-fill\)/);
    assert.match(primary, /border:\s*1px solid var\(--gt-admin-lacquer-line\)/);
    assert.match(primary, /box-shadow:\s*var\(--gt-admin-lacquer-shadow\)/);
    assert.match(primary, /color:\s*var\(--gt-admin-white\)/);
    assert.match(primary, /overflow:\s*hidden/, 'the sheen is clipped to the pill');
    assert.match(primary, /border-radius:\s*var\(--gt-admin-radius-pill\)/);
    assert.match(primary, /min-height:\s*38px/);
    assert.match(tokensCss, /\.gt-admin-scope :is\(\.btn-primary, \.gt-admin-btn-primary\)::after \{[^}]*left:\s*-60%[^}]*width:\s*45%[^}]*skewX\(-18deg\)[^}]*600ms cubic-bezier\(0\.2, 0\.8, 0\.2, 1\)/);
    assert.match(tokensCss, /:is\(\.btn-primary, \.gt-admin-btn-primary\):is\(:hover, :focus-visible\):not\(:disabled\)::after \{ left: 120%; \}/);
    assert.match(tokensCss, /@media \(prefers-reduced-motion: reduce\) \{[^}]*::after \{ display: none; \}/, 'the sweep is removed under reduced motion');
    assert.doesNotMatch(primary, /accent|sky|found|warn/, 'no colour role borrowed');
    // The secrets panel's own primary button is the same lacquer, through tokens.
    const secrets = (relative) => read(ADMIN, ...relative.split('/'));
    const gs = body(secrets('secrets/secrets.css'), '.gs-btn.primary');
    assert.match(gs, /background:\s*var\(--gt-admin-lacquer-fill\)/);
    assert.match(gs, /color:\s*var\(--gt-admin-white\)/);
    assert.doesNotMatch(gs, /accent|sky|found|warn/);
    assert.match(body(secrets('secrets/secrets.css'), '.gs-btn'), /border-radius:\s*var\(--gt-admin-radius-pill\)/);
    assert.match(body(secrets('secrets/secrets.css'), '.gs-btn'), /background:\s*var\(--gt-admin-secondary-fill\)/, 'glass secondary');
    assert.match(body(tokensCss, '.gt-admin-btn'), /background:\s*var\(--gt-admin-secondary-fill\)/, 'glass secondary');
    // Passed marks are the blue mark, not the accent alias (DESIGN.md: blue means passed).
    assert.match(secrets('_ui/primitives.css'), /\.gt-mk\[data-mark="pass"\] \{ color: var\(--gt-admin-blue-mark\); \}/);
    // The secrets panel's own passed mark is the glossy orb (DESIGN.md section 4), never a flat blue.
    assert.match(body(secrets('secrets/secrets.css'), '.gs-mark.dot.accent'), /background:\s*var\(--gt-admin-orb\);\s*box-shadow:\s*var\(--gt-admin-orb-glow\)/);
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

  it('the launch page (it replaced the orange hn-launch page) is token-native and stays at zero', () => {
    const page = read(ADMIN, '(console)', 'launch', 'LaunchView.tsx');
    assert.equal(counts['(console)/launch/LaunchView.tsx'] || 0, 0);
    assert.deepEqual(hue.findHueBreaches(page).utilities, []);
    assert.doesNotMatch(page, /background:\s*"#/);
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
    // The repository's own files (tests/helpers/repo-files.js), not whatever sits in the directory.
    const walkWebsite = () => selectFiles({
      under: 'website', skipDirs: new Set(['node_modules', '.next', '__screens__']),
      exts: new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.css']),
    }).map((rel) => path.join(ROOT, rel));
    const RETIRED = /gatetest-admin-theme|ADMIN_THEME_STORAGE_KEY|ADMIN_THEME_TOKENS|getAdminThemeScript|admin\/theme-script|readStoredAdminTheme|applyAdminTheme/;
    const files = walkWebsite();
    assert.ok(files.length > 500, 'anti-vacuity: the website tree was walked');
    const hits = files.filter((f) => RETIRED.test(read(f))).map((f) => path.relative(WEBSITE, f));
    // The one allowed mention: admin-tokens.spec.ts plants the retired key to prove it is inert.
    assert.deepEqual(hits.filter((f) => f !== 'e2e/admin-tokens.spec.ts'), []);
  });
});

describe('no green in the admin: passed is blue (DESIGN.md has no green)', () => {
  const GREEN_UTILITY = /(?<![\w-])(?:[a-z0-9-]+:)*(?:bg|text|border(?:-[trblxyse])?|ring|from|via|to|fill|stroke|outline|divide|accent|decoration|shadow|placeholder|caret)-(?:emerald|teal|green|lime|cyan)-\d{2,3}(?:\/\d{1,3})?(?![\w-])/;

  it('control: the shapes that shipped are caught, the replacements are not', () => {
    for (const bad of ['text-emerald-700', 'bg-emerald-600', 'focus:ring-emerald-500/30', 'accent-emerald-500', 'hover:text-teal-700', 'border-l-emerald-500']) {
      assert.match(bad, GREEN_UTILITY, bad);
    }
    for (const ok of ['text-[var(--gt-admin-sky)]', 'btn-primary', 'bg-[image:var(--gt-admin-orb)]', 'accent-[var(--gt-admin-blue-mark)]', 'text-accent']) {
      assert.doesNotMatch(ok, GREEN_UTILITY, ok);
    }
  });

  it('no emerald, teal, green, lime or cyan utility (and no teal literal) in any admin file outside the console', () => {
    const files = adminSources().filter(notConsole);
    assert.ok(files.length > 40, 'anti-vacuity: the admin tree was scanned');
    const offenders = files.filter((f) => GREEN_UTILITY.test(read(f)) || /#0f766e|#14b8a6/i.test(read(f))).map(rel);
    assert.deepEqual(offenders, [], 'passed / up / ok is the blue mark or --gt-admin-sky text, never green');
  });
});
