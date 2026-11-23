// The enterprise mega-menu header (website/app/components/Navbar.tsx,
// NavParts.tsx, NavMobileSheet.tsx, site-nav.ts NAV_MENUS, mega-nav.css).
//
// Doctrine 3: each rule has its control pair. A dead href must fail the
// resolver (negative control) before "every href resolves" means anything.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '..', 'website', 'app');
const read = (...p) => fs.readFileSync(path.join(APP, ...p), 'utf8');

const NAV = read('components', 'site-nav.ts');
const NAVBAR = read('components', 'Navbar.tsx');
const SHEET = read('components', 'NavMobileSheet.tsx');
const CSS = read('components', 'mega-nav.css');

/** The part of site-nav.ts that defines the menus (above NAV_LINKS). */
const MENUS_SRC = NAV.slice(NAV.indexOf('export const NAV_MENUS'), NAV.indexOf('export const NAV_LINKS'));

const DYNAMIC = {
  for: { dir: '[country]', source: ['for', 'countries.ts'] },
  'use-cases': { dir: '[slug]', source: ['use-cases', 'use-cases-catalog.ts'] },
};

/** Does an internal href land on a page that exists in website/app? */
function routeExists(href) {
  const clean = href.split('#')[0].replace(/^\//, '').replace(/\/$/, '');
  if (clean === '') return fs.existsSync(path.join(APP, 'page.tsx'));
  if (fs.existsSync(path.join(APP, clean, 'page.tsx'))) return true;
  const [head, slug, ...rest] = clean.split('/');
  const dyn = DYNAMIC[head];
  if (!dyn || !slug || rest.length) return false;
  if (!fs.existsSync(path.join(APP, head, dyn.dir, 'page.tsx'))) return false;
  return read(...dyn.source).includes(`slug: "${slug}"`);
}

const hrefs = [...MENUS_SRC.matchAll(/href:\s*"(\/[^"]*)"/g)].map((m) => m[1]);

describe('mega-nav: every internal link is a route that exists', () => {
  it('negative control: a route that does not exist fails the resolver', () => {
    assert.equal(routeExists('/definitely-not-a-route'), false);
    assert.equal(routeExists('/for/atlantis'), false);
    assert.equal(routeExists('/use-cases/not-a-use-case'), false);
  });

  it('positive control: real routes pass, static and dynamic', () => {
    for (const ok of ['/playground', '/for/uk', '/use-cases/ci-cd-quality-gate', '/docs/api']) {
      assert.equal(routeExists(ok), true, ok);
    }
  });

  it('every typed href in NAV_MENUS resolves', () => {
    assert.ok(hrefs.length >= 40, `expected a full menu, found ${hrefs.length} hrefs`);
    const dead = hrefs.filter((h) => !routeExists(h));
    assert.deepEqual(dead, []);
  });

  it('the region column is derived from the one country list, and each country page exists', () => {
    assert.match(NAV, /import \{ COUNTRIES \} from "\.\.\/for\/countries"/);
    assert.match(NAV, /href: `\/for\/\$\{c\.slug\}`/);
    const slugs = [...read('for', 'countries.ts').matchAll(/^\s{4}slug: "([^"]+)"/gm)].map((m) => m[1]);
    assert.ok(slugs.length >= 7);
    for (const s of slugs) assert.equal(routeExists(`/for/${s}`), true, s);
  });

  it('every featured image is an existing render', () => {
    for (const m of MENUS_SRC.matchAll(/image:\s*"(\/[^"]+)"/g)) {
      assert.ok(fs.existsSync(path.resolve(APP, '..', 'public', m[1].slice(1))), m[1]);
    }
  });
});

describe('mega-nav: content rules', () => {
  it('has the four groups, each with a feature card and a foot link', () => {
    for (const label of ['Product', 'Solutions', 'Ecosystem', 'Resources']) {
      assert.match(MENUS_SRC, new RegExp(`label: "${label}",\\n\\s+columns:`));
    }
    assert.equal((MENUS_SRC.match(/featured: \{/g) || []).length, 4);
    assert.equal((MENUS_SRC.match(/foot: \{/g) || []).length, 4);
  });

  it('pricing-bound items are salesOnly, so a paused build-out advertises no checkout', () => {
    for (const m of MENUS_SRC.matchAll(/\{[^{}]*href: "\/pricing"[^{}]*\}/g)) {
      assert.match(m[0], /salesOnly: true/, m[0]);
    }
    assert.match(NAV, /export function visibleColumns/);
    assert.match(NAVBAR, /visibleColumns\(menu, salesOpen\)/);
    assert.match(SHEET, /visibleColumns\(menu, salesOpen\)/);
  });

  it('counts come from the generated stats, never typed', () => {
    assert.match(MENUS_SRC, /\$\{modules\}/);
    assert.doesNotMatch(MENUS_SRC, /\b1[0-9]{2} modules\b/);
  });

  it('names no AI vendor, model, server host or infrastructure vendor', () => {
    const banned = /claude|anthropic|opus|sonnet|fable|vultr|cloudflare|neon\b|resend|postgres|hetzner|aws\b|digitalocean|caddy|systemd/i;
    assert.doesNotMatch(MENUS_SRC, banned);
    assert.doesNotMatch(read('components', 'NavParts.tsx'), banned);
  });
});

describe('mega-nav: keyboard, focus and no-script behaviour', () => {
  it('desktop triggers are disclosure buttons with aria-expanded and aria-controls', () => {
    assert.match(NAVBAR, /aria-expanded=\{isOpen\}/);
    assert.match(NAVBAR, /aria-controls=\{id\}/);
    assert.match(NAVBAR, /<button\s+type="button"\s+data-mega-trigger/);
  });

  it('Escape closes a panel and returns focus to its trigger', () => {
    assert.match(NAVBAR, /e\.key !== "Escape"/);
    assert.match(NAVBAR, /trigger\.focus\(\)/);
  });

  it('hover opens after an intent delay, mouse pointers only, and leaving closes after a longer one', () => {
    const open = Number(NAVBAR.match(/OPEN_DELAY_MS = (\d+)/)[1]);
    const close = Number(NAVBAR.match(/CLOSE_DELAY_MS = (\d+)/)[1]);
    assert.ok(open >= 100, 'open delay');
    assert.ok(close > open, 'close is slower than open');
    assert.match(NAVBAR, /e\.pointerType === "mouse"/);
  });

  it('tabbing out of a group closes it (onBlur with relatedTarget)', () => {
    assert.match(NAVBAR, /onBlur=\{\(e\) => \{ if \(!e\.currentTarget\.contains\(e\.relatedTarget/);
  });

  it('the phone sheet is a modal dialog with a focus trap, Escape, scroll lock and focus return', () => {
    assert.match(SHEET, /role="dialog"/);
    assert.match(SHEET, /aria-modal="true"/);
    assert.match(SHEET, /e\.key === "Escape"/);
    assert.match(SHEET, /e\.key !== "Tab"/);
    assert.match(SHEET, /document\.body\.style\.overflow = "hidden"/);
    assert.match(SHEET, /opener\?\.focus/);
    assert.match(SHEET, /aria-expanded=\{isOpen\}/);
  });

  it('the sheet is only mounted while open and its close handler is stable', () => {
    assert.match(NAVBAR, /\{sheet && <NavMobileSheet/);
    assert.match(NAVBAR, /useCallback\(\(\) => setSheet\(false\), \[\]\)/);
  });

  it('every link is reachable without script', () => {
    assert.match(NAVBAR, /<noscript>/);
    assert.match(NAVBAR, /Primary \(no script\)/);
  });

  it('opening a panel moves nothing: the panel is absolute and the groups are left-aligned', () => {
    assert.match(CSS, /\.mega-panel\s*\{[^}]*position:\s*absolute/);
    assert.match(NAVBAR, /flex-1 items-center/);
  });

  it('motion is removed under prefers-reduced-motion (the animation lives only in no-preference)', () => {
    const anim = CSS.indexOf('animation: mega-in');
    const block = CSS.lastIndexOf('@media', anim);
    assert.match(CSS.slice(block, anim), /prefers-reduced-motion:\s*no-preference/);
  });

  it('the stylesheet carries no colour literal', () => {
    assert.doesNotMatch(CSS, /#[0-9a-fA-F]{3,8}(?![\w-])|rgba?\(|hsla?\(/);
  });
});
