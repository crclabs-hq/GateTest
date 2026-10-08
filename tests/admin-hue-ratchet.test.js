'use strict';

// ADMIN HUE RATCHET — admin PR #1, "Tokens, Geist, hue ratchet"
// (docs/admin-audit/05-synthesis.md §2, §4 and §6 proof 1).
//
// Craig, 2026-09-30: one clean White and one clean Black theme with identical
// structure; NO red, orange, amber or yellow anywhere in the owner console.
// Measured on main before this change: 210 warm utilities and literals across
// 22 admin files (187 left after it, in 20), success/warning/danger tokens valued #059669 / #b45309 /
// #dc2626, a #0f172a sidebar in the White theme, and a theme control that
// carried role=radio AND aria-pressed at once.
//
// What this file pins:
//   1. the hue law itself (website/app/lib/admin-hue.js — the one definition
//      the browser walk in website/e2e/admin-tokens.spec.ts also imports);
//   2. the token contract in website/app/admin/tokens.css — the §2 values,
//      identical structure in all three theme blocks, no warm token, no
//      dark rail, legacy names as pure aliases, WCAG contrast;
//   3. a per-file SOURCE ratchet: a new warm utility, literal or pictographic
//      glyph (emoji paint their own colour; zero allowed) anywhere under
//      website/app/admin fails here, and a file that drops below its pinned
//      count fails until the pin is lowered — the allowlist only shrinks;
//   4. the neutraliser: every warm utility still in use renders as ink (a
//      mapping in tokens.css), and a mapping nothing uses is deleted;
//   5. Geist self-hosted, and the theme control's radiogroup roles.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const hue = require('../website/app/lib/admin-hue.js');

const ROOT = path.join(__dirname, '..');
const ADMIN = path.join(ROOT, 'website', 'app', 'admin');
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const tokensCss = read(ADMIN, 'tokens.css');
const adminCss = read(ADMIN, 'admin.css');

// Per-file count of warm utilities + warm literals still in admin source.
// ONLY EVER LOWER THESE. A file reaching zero leaves the list; the list
// reaching empty is first-wave PR #12's exit criterion.
const RATCHET = Object.freeze({
  'compliance/page.tsx': 20,
  'feedback/page.tsx': 5,
  'health/page.tsx': 18,
  'integrations/tallrig/page.tsx': 3,
  'learning/page.tsx': 14,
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

// The §2 token table, White then Black — one definition, shared with the
// browser walk in website/e2e/admin-tokens.spec.ts.
const TOKEN_TABLE = hue.ADMIN_THEME_TOKENS;

function adminSources(dir = ADMIN, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) adminSources(full, out);
    else if (/\.(tsx?|jsx?|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const rel = (file) => path.relative(ADMIN, file).split(path.sep).join('/');
// tokens.css is where the neutraliser NAMES the warm utilities it maps to ink.
const scanned = () => adminSources().filter((f) => rel(f) !== 'tokens.css');

/** The three theme blocks of tokens.css, as {name: value} maps. */
function themeBlocks() {
  const white = tokensCss.match(/^:root \{([^}]*)\}/m);
  const system = tokensCss.match(/:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/);
  const black = tokensCss.match(/^:root\[data-theme="dark"\] \{([^}]*)\}/m);
  assert.ok(white && system && black, 'tokens.css must keep all three #690 theme blocks');
  const parse = (body) => Object.fromEntries([...body.matchAll(/(--gt-admin-[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  return { white: parse(white[1]), system: parse(system[1]), black: parse(black[1]) };
}

describe('the hue law (website/app/lib/admin-hue.js)', () => {
  it('parses hex and rgb() forms, and refuses what it cannot read', () => {
    assert.deepEqual(hue.parseColor('#fff'), { r: 1, g: 1, b: 1, a: 1 });
    assert.equal(hue.parseColor('#0f766e80').a.toFixed(2), '0.50');
    assert.deepEqual(hue.parseColor('rgb(255, 0, 0)'), { r: 1, g: 0, b: 0, a: 1 });
    assert.equal(hue.parseColor('rgb(255 0 0 / 0.5)').a, 0.5);
    assert.equal(hue.parseColor('rgba(100%, 0%, 0%, 1)').r, 1);
    for (const bad of ['red', 'var(--x)', 'oklch(0.6 0.2 30)', '#12', 'rgb(1,2)', '', null]) {
      assert.equal(hue.parseColor(bad), null, `must not guess at ${bad}`);
    }
  });

  it('band edges: 0–65 and 330–360 are banned, 66–329 are not', () => {
    for (const h of [0, 30, 65, 330, 345, 360]) assert.equal(hue.isBannedHue(h), true, `${h}`);
    for (const h of [65.5, 66, 120, 175, 214, 329]) assert.equal(hue.isBannedHue(h), false, `${h}`);
  });

  it('POSITIVE CONTROL: the colours that used to ship break the law', () => {
    const warm = {
      'danger #dc2626': '#dc2626',
      'warning #b45309': '#b45309',
      'red-500': '#ef4444',
      'amber-500': '#f59e0b',
      'yellow-400': '#facc15',
      'orange-500': '#f97316',
      'pink-800 (336°)': '#9d174d',
      'amber wash at 10%': 'rgba(245, 158, 11, 0.1)',
    };
    for (const [name, c] of Object.entries(warm)) assert.equal(hue.breaksHueLaw(c), true, name);
  });

  it('NEGATIVE CONTROL: greys, the accent, cool hues and transparency pass', () => {
    const fine = ['#ffffff', '#000000', '#687280', '#3f4752', '#0f766e', '#2dd4bf', '#059669', '#2563eb', '#7c3aed', 'rgba(245, 158, 11, 0)', 'rgba(0, 0, 0, 0.4)'];
    for (const c of fine) assert.equal(hue.breaksHueLaw(c), false, c);
    assert.equal(hue.breaksHueLaw('not a colour'), null, 'unreadable is null, never a pass');
  });

  it('source matcher: token-bounded utilities with variants and opacity, and warm literals only', () => {
    const src = 'a text-red-600 hover:bg-amber-500/40 border-l-red-500 bored-500 text-red-600x text-reddish-500 #0f766e #dc2626';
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

  it('contrast is WCAG 2.x and refuses unreadable input', () => {
    assert.equal(hue.contrastRatio('#000000', '#ffffff').toFixed(1), '21.0');
    assert.equal(hue.contrastRatio('#ffffff', '#ffffff'), 1);
    assert.equal(hue.contrastRatio('teal', '#ffffff'), null);
  });
});

describe('token contract (website/app/admin/tokens.css)', () => {
  it('White and Black carry the §2 values, and system-Black equals explicit Black', () => {
    const { white, system, black } = themeBlocks();
    for (const [name, [w, b]] of Object.entries(TOKEN_TABLE)) {
      assert.equal(white[name], w, `${name} (White)`);
      assert.equal(black[name], b, `${name} (Black)`);
    }
    assert.deepEqual(system, black, 'prefers-color-scheme Black must be the explicit Black block, value for value');
  });

  it('identical structure: the three theme blocks define the same token names', () => {
    const { white, system, black } = themeBlocks();
    assert.deepEqual(Object.keys(system).sort(), Object.keys(white).sort());
    assert.deepEqual(Object.keys(black).sort(), Object.keys(white).sort());
  });

  it('no theme value breaks the hue law', () => {
    const { white, black } = themeBlocks();
    for (const [name, value] of Object.entries({ ...white, ...black })) {
      for (const lit of value.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) || []) {
        assert.equal(hue.breaksHueLaw(lit), false, `${name}: ${lit}`);
      }
    }
  });

  it('text tokens meet contrast on bg and surface-2 in both themes (ink-3 ≥ 4.5, ink-1/2 ≥ 7)', () => {
    const { white, black } = themeBlocks();
    for (const t of [white, black]) {
      for (const ground of ['--gt-admin-bg', '--gt-admin-surface-2']) {
        assert.ok(hue.contrastRatio(t['--gt-admin-ink-1'], t[ground]) >= 7, `ink-1 on ${ground}`);
        assert.ok(hue.contrastRatio(t['--gt-admin-ink-2'], t[ground]) >= 7, `ink-2 on ${ground}`);
        assert.ok(hue.contrastRatio(t['--gt-admin-ink-3'], t[ground]) >= 4.5, `ink-3 on ${ground}`);
      }
      assert.ok(hue.contrastRatio(t['--gt-admin-accent'], t['--gt-admin-bg']) >= 4.5, 'accent on bg');
    }
  });

  it('no success / warning / danger / sidebar token is defined or used anywhere in the admin', () => {
    const offenders = [];
    for (const file of adminSources()) {
      for (const m of read(file).matchAll(/--gt-admin-(?:success|warning|danger|sidebar-[a-z-]+)\b/g)) offenders.push(`${rel(file)}: ${m[0]}`);
    }
    assert.deepEqual(offenders, []);
  });

  it('legacy names are single var() aliases of a canonical token, never values', () => {
    const legacy = ['bg-alt', 'fg', 'fg-secondary', 'muted', 'border', 'border-strong', 'accent-hover', 'shadow-md'];
    for (const name of legacy) {
      const defs = [...tokensCss.matchAll(new RegExp(`--gt-admin-${name}:\\s*([^;]+);`, 'g'))];
      assert.equal(defs.length, 1, `--gt-admin-${name} defined ${defs.length} times`);
      assert.match(defs[0][1], /^var\(--gt-admin-[a-z0-9-]+\)$/, `--gt-admin-${name} must alias a token`);
    }
  });

  it('the rail is the page background in both themes (no dark sidebar)', () => {
    const rule = adminCss.match(/\.gt-admin-sidebar \{([^}]*)\}/);
    assert.ok(rule, '.gt-admin-sidebar rule missing');
    assert.match(rule[1], /background:\s*var\(--gt-admin-bg\)/);
  });

  it('no primary button sets its own colour inline (an inline style beats the ink rule and paired ink-on-ink in Black)', () => {
    // Reviewer, PR #991: Forensic Scan kept style={{ background: "#111827" }},
    // so in Black its #000 label sat on #111827 at 1.18:1. Five buttons did it.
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

  it('primary controls are ink; the accent marks only the current nav and focus in the shell', () => {
    assert.match(tokensCss, /\.gt-admin-scope \.btn-primary \{[^}]*background:\s*var\(--gt-admin-ink-1\)/);
    assert.match(adminCss, /\[role="radio"\]\[aria-checked="true"\] \{[^}]*background:\s*var\(--gt-admin-ink-1\)/);
    const accentRules = [...adminCss.matchAll(/([^{}]+)\{[^}]*var\(--gt-admin-accent\)[^}]*\}/g)].map((m) => m[1].trim());
    const allowed = /aria-current="page"\]::before|\.gt-admin-dot\.ok|\.gt-admin-badge\.ok|data-state="ok"|caret|:is\(input:not/;
    assert.deepEqual(accentRules.filter((sel) => !allowed.test(sel)), [], 'accent used outside pass / focus / nav');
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
    assert.deepEqual(grew, [], 'new warm hue in the admin — use ink tokens and a mark, never a colour');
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

describe('neutraliser (tokens.css "Warm utilities, neutralised")', () => {
  const selectorFor = (u) => `.${u.replace(/[:/]/g, (c) => `\\${c}`)}`;
  const used = new Set(scanned().flatMap((f) => hue.findHueBreaches(read(f)).utilities));
  const neutraliser = tokensCss.slice(tokensCss.indexOf('Warm utilities, neutralised'), tokensCss.indexOf('Buttons and callouts'));

  it('every warm utility still used in the admin renders as ink', () => {
    const unmapped = [...used].filter((u) => !new RegExp(`${selectorFor(u).replace(/[.\\/]/g, '\\$&')}(?![\\w-])`).test(neutraliser));
    assert.deepEqual(unmapped, [], 'add these to the neutraliser (or remove them from the tab)');
  });

  it('a mapping nothing uses is deleted, so the block shrinks with the ratchet', () => {
    const mapped = [...neutraliser.matchAll(/\.((?:hover\\:)?(?:text|bg|border(?:-l)?|from|to|shadow|ring)-(?:red|orange|amber|yellow|rose|pink)-\d+(?:\\\/\d+)?)(?![\w-])/g)]
      .map((m) => m[1].replace(/\\/g, ''));
    assert.ok(mapped.length > 0, 'control: the parser must see the mappings');
    assert.deepEqual(mapped.filter((u) => !used.has(u)), []);
  });
});

describe('Geist self-hosted, theme control roles', () => {
  it('admin/layout.tsx loads both Geist files with next/font/local onto the admin scope', () => {
    const layout = read(ADMIN, 'layout.tsx');
    assert.match(layout, /from "next\/font\/local"/);
    for (const file of ['geist-latin.woff2', 'geist-mono-latin.woff2']) {
      assert.match(layout, new RegExp(`public/fonts/${file.replace('.', '\\.')}`));
      assert.ok(fs.statSync(path.join(ROOT, 'website', 'public', 'fonts', file)).size > 10_000, `${file} missing or empty`);
    }
    assert.match(layout, /gt-admin-scope \$\{geist\.variable\} \$\{geistMono\.variable\}/);
    assert.match(tokensCss, /\.gt-admin-scope \{[^}]*--gt-admin-sans:\s*var\(--gt-admin-font-geist/);
  });

  it('ThemeToggle is a radiogroup of radios labelled System / White / Black, aria-checked only', () => {
    const src = read(ADMIN, 'ThemeToggle.tsx');
    assert.match(src, /role="radiogroup"/);
    assert.match(src, /role="radio"/);
    assert.match(src, /aria-checked=\{checked\}/);
    assert.doesNotMatch(src, /aria-pressed/, 'a radio never also claims to be a toggle button');
    assert.match(src, /label: "White"/);
    assert.match(src, /label: "Black"/);
    assert.match(src, /tabIndex=\{checked \? 0 : -1\}/, 'one tab stop: roving tabindex');
  });
});
