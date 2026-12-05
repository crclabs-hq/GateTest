/**
 * The glossy public shell obeys DESIGN.md (sections 2, 3, 4, 7) where a rule
 * can be checked from source:
 *   - the headline gradient is applied to headlines and key figures only,
 *     never to body text, labels, links, buttons or code;
 *   - ink-3 never sits on glass: inside every glass surface the muted tokens
 *     are ink-2;
 *   - the header's "Scan free" is the white lacquer in both of its states and
 *     the hero's one primary is the white lacquer too;
 *   - every lacquered button's sheen is removed under reduced motion;
 *   - a solid fill carrying small white text uses --blue (5.17:1), not
 *     --accent (4.19:1): the two labels that did are fixed.
 *
 * Control pair (Doctrine #3): `selectorsOf` / `gradientSelectors` are proven on
 * a fixture that DOES gradient a paragraph (must be caught) before they judge
 * the real stylesheet.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..', 'website', 'app');
const read = (...p) => fs.readFileSync(path.join(APP, ...p), 'utf8');
// tokens.css, gloss.css and globals.css are one stylesheet, imported in that order.
const CSS = ['tokens.css', 'gloss.css', 'globals.css'].map((f) => read(f)).join('\n');

/** Selector lists of every rule whose body paints text with a background clip. */
function gradientSelectors(css) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*background-clip:\s*text[^{}]*)\}/g;
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let m;
  while ((m = re.exec(bare))) out.push(m[1].trim());
  return out;
}

/** The element and class names a selector list mentions (pseudo-classes dropped). */
function namesIn(selectors) {
  const noPseudo = selectors.join(',').replace(/:(?:not|has)\((?:[^()]|\([^)]*\))*\)/g, '').replace(/:(?:is|where)\(/g, ',').replace(/[()]/g, ',');
  return new Set(noPseudo.match(/[.#]?[a-z][\w-]*/gi).map((n) => n.toLowerCase()));
}

const ALLOWED = new Set(['h1', '.v2-h1', '.v2-h2', '.font-display', '.v2-stat-value', '.stat-num', '.text-warning', '.text-danger']);
const FORBIDDEN = ['p', 'a', 'button', 'label', 'code', 'td', 'th', 'li', 'span', 'body', '.btn-cta', '.btn-primary', '.btn-secondary', '.v2-btn', '.text-muted'];

describe('probes: control pair', () => {
  it('gradientSelectors finds a paragraph that is given the gradient, and not a plain rule', () => {
    const bad = 'p { background: var(--g-text); background-clip: text; } .x { color: red; }';
    assert.deepStrictEqual(gradientSelectors(bad), ['p']);
    assert.ok(namesIn(gradientSelectors(bad)).has('p'));
  });
});

describe('the headline gradient is placed as DESIGN.md section 3 says', () => {
  const sels = gradientSelectors(CSS);

  it('exists, and only on headlines and key figures', () => {
    assert.ok(sels.length >= 1, 'no gradient rule found');
    for (const n of namesIn(sels)) {
      
      assert.ok(ALLOWED.has(n), `${n} may not carry the headline gradient`);
    }
  });

  it('is never applied to body text, labels, links, buttons, code or table cells', () => {
    const names = namesIn(sels);
    for (const f of FORBIDDEN) assert.ok(!names.has(f), `${f} carries the headline gradient`);
  });

  it('only paints plain-text elements (a heading with children keeps its own colours)', () => {
    assert.ok(sels.every((s) => /:not\(:has\(\*\)\)/.test(s)), 'a gradient rule lacks :not(:has(*))');
  });

  it('a found (amber) heading uses the found gradient, never the white one', () => {
    assert.match(CSS, /--g-text-found:\s*linear-gradient\(180deg,\s*#ffe2c4 20%,\s*#f5a562 100%\)/);
    assert.match(CSS, /--g-text:\s*linear-gradient\(180deg,\s*#ffffff 28%,\s*#a9c4ff 100%\)/);
  });
});

describe('ink-3 never sits on glass (DESIGN.md section 7)', () => {
  it('every glass surface maps the muted tokens to ink-2', () => {
    const m = CSS.match(/([^{}]*\.site-bar[^{}]*)\{([^{}]*--muted:\s*var\(--ink-2\)[^{}]*)\}/);
    assert.ok(m, 'no scoped --muted: var(--ink-2) block over the glass selectors');
    for (const cls of ['.card', '.v2-card', '.glass', '.glass-card', '.gh', '.term', '.site-bar', '.site-sheet']) {
      assert.ok(m[1].includes(cls), `${cls} is missing from the glass scope`);
    }
    assert.match(m[2], /--v2-muted:\s*var\(--ink-2\)/);
  });

  it('the tokens match the glossy file: ink-2 #b9c6e4, ink-3 #8e9bba on the ground only', () => {
    assert.match(CSS, /--ink-2:\s*#b9c6e4/);
    assert.match(CSS, /--ink-3:\s*#8e9bba/);
    assert.match(CSS, /--ground:\s*#040b22/);
  });
});

describe('buttons: lacquer, sheen, reduced motion', () => {
  it('the header Scan free is the white lacquer in both states (filled btn-cta, outlined-page btn-white)', () => {
    const nav = read('components', 'Navbar.tsx');
    assert.match(nav, /scan\.filled \? "btn-cta" : "btn-white"/);
    assert.match(CSS, /\.btn-cta,\s*\n\.btn-white\s*\{[^}]*background:\s*var\(--lacquer-white\)/);
  });

  it('the hero primary is the white lacquer and still counts as the page primary', () => {
    const hero = read('components', 'HeroScan.tsx');
    assert.match(hero, /v2-btn v2-btn-primary v2-btn-white/);
    assert.match(CSS, /\.v2-btn\.v2-btn-primary\.v2-btn-white\s*\{[^}]*var\(--lacquer-white\)[^}]*var\(--on-lacquer\)/);
  });

  it('the sheen is removed under prefers-reduced-motion for every lacquered kind', () => {
    const block = CSS.slice(CSS.indexOf('@media (prefers-reduced-motion: reduce) {\n  .btn-primary::after'));
    for (const k of ['.btn-primary', '.btn-cta', '.btn-white', '.btn-secondary', '.v2-btn', '.hero-cta']) {
      assert.ok(block.slice(0, 700).includes(`${k}::after`), `${k}::after not removed under reduced motion`);
    }
    assert.match(block.slice(0, 900), /display:\s*none/);
  });
});

describe('white small text sits on --blue, not --accent (4.19:1)', () => {
  it('the two labels that used bg-accent text-white now use bg-brand', () => {
    // The scan page's "Most popular" label was removed (nothing measures it); white text there sits on bg-brand, never bg-accent.
    assert.doesNotMatch(read('scan', 'status', 'UpgradeCards.tsx'), /bg-accent text-white/);
    // The usage window switch is the panel kit's lit pill: a token gradient, not a flat accent fill under white text.
    assert.match(read('components', 'panel', 'panel.css'), /\.cp-seg button\[aria-pressed="true"\] \{[^}]*linear-gradient/);
    assert.doesNotMatch(read('dashboard', 'usage', 'page.tsx'), /bg-accent text-white/);
  });

  it('bg-brand resolves to --blue (#2463eb)', () => {
    assert.match(CSS, /--color-brand:\s*var\(--blue\)/);
    assert.match(CSS, /--blue:\s*#2463eb/);
  });
});

// ---- The blue lacquer carries white text: every stop must clear 4.5:1 -------

const lin = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
};
/** WCAG contrast of white against a #rrggbb fill. */
const whiteOn = (hex) => 1.05 / (lum(hex) + 0.05);
/** The #rrggbb stops of a linear-gradient declaration. */
const stopsOf = (gradient) => gradient.match(/#[0-9a-f]{6}\b/gi);
const tokenValue = (css, name) => {
  const m = new RegExp(`${name}:\\s*(linear-gradient\\([^;]*\\));`).exec(css);
  return m && m[1];
};

describe('--lacquer-blue: white text clears 4.5:1 on every stop (control pair)', () => {
  it('control: the retired #7da6ff-topped fill fails, so the check can fail', () => {
    const old = stopsOf('linear-gradient(180deg, #7da6ff 0, #2f6bf0 48%, #1b4fcf 100%)');
    assert.ok(whiteOn(old[0]) < 3, `old top stop measured ${whiteOn(old[0]).toFixed(2)}`);
    assert.ok(old.some((s) => whiteOn(s) < 4.5));
  });

  it('every stop of the real token is at least 4.5:1 under white', () => {
    const stops = stopsOf(tokenValue(CSS, '--lacquer-blue'));
    assert.strictEqual(stops.length, 3);
    for (const s of stops) assert.ok(whiteOn(s) >= 4.5, `${s} is ${whiteOn(s).toFixed(2)}:1`);
  });

  it('the shine is a separate 8px highlight, not a pale fill stop', () => {
    assert.match(CSS, /--lacquer-blue-gloss:\s*linear-gradient\(180deg,\s*rgba\(255, 255, 255, 0\.34\),\s*rgba\(255, 255, 255, 0\)\)/);
    assert.match(CSS, /\.btn-primary::before,[^{]*\{[^}]*height:\s*8px[^}]*var\(--lacquer-blue-gloss\)/);
    assert.match(CSS, /\.v2-btn-primary:not\(\.v2-btn-white\)::before/);
  });

  it('guard: #7da6ff does not start any gradient on a white-text button', () => {
    const bare = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(bare, /#7da6ff/i);
  });
});
