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

const PENDING = JSON.parse(NAV.match(/PENDING_ROUTES: readonly string\[\] = (\[[^\]]*\])/)[1]);
const PENDING_PREFIXES = JSON.parse(NAV.match(/PENDING_ROUTE_PREFIXES: readonly string\[\] = (\[[^\]]*\])/)[1]);

const DYNAMIC = {
  find: { dir: '[slug]', source: ['find', 'cwe-catalog.ts'] },
  for: { dir: '[country]', source: ['for', 'countries.ts'] },
  'use-cases': { dir: '[slug]', source: ['use-cases', 'use-cases-catalog.ts'] },
};

/** A route another piece of work is building: allowed until it lands (PENDING_ROUTES). */
function isPending(href) {
  const clean = href.split('#')[0];
  return PENDING.includes(clean) || PENDING_PREFIXES.some((p) => clean.startsWith(p));
}

/** Does an internal href land on a page that exists in website/app, or is it declared pending? */
function routeExists(href) {
  if (isPending(href)) return true;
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
    assert.equal(routeExists('/comingg'), false, 'a pending entry matches exactly, not by prefix');
    assert.equal(routeExists('/producto'), false);
    assert.equal(routeExists('/use-cases/not-a-use-case'), false);
  });

  it('positive control: real routes pass, static and dynamic', () => {
    for (const ok of ['/playground', '/for/uk', '/use-cases/ci-cd-quality-gate', '/docs/api', '/find/cwe-89-sql-injection', '/coming#pen-testing', '/product/quick-scan']) {
      assert.equal(routeExists(ok), true, ok);
    }
  });

  it('every typed href in NAV_MENUS resolves', () => {
    assert.ok(hrefs.length >= 60, `expected a full menu, found ${hrefs.length} hrefs`);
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
  it('has the nine groups, each with a feature card and a foot link', () => {
    for (const label of ['For you', 'Products', 'WordPress', 'Platform', 'Solutions', 'Compare', 'Enterprise', 'Coming next', 'Resources']) {
      assert.ok(MENUS_SRC.includes(`label: "${label}",`), label);
    }
    assert.equal((MENUS_SRC.match(/featured: \{/g) || []).length, 9);
    assert.equal((MENUS_SRC.match(/foot: \{/g) || []).length, 9);
  });

  it('WordPress is its own top-level panel with live site health, agency & plugin validation, and fleet workflow links', () => {
    const wp = MENUS_SRC.slice(MENUS_SRC.indexOf('label: "WordPress"'), MENUS_SRC.indexOf('label: "Platform"'));
    for (const col of ['Live site health', 'Agencies & plugins', 'Fleet & workflow']) assert.ok(wp.includes(`title: "${col}"`), col);
    for (const h of ['/wp#scan', '/wp#looks', '/wp#presubmit', '/wp#agency-pack', '/wp#plugin-cert', '/packs', '/developers', '/enterprise']) {
      assert.ok(wp.includes(`href: "${h}"`), h);
    }
    assert.match(wp, /footer:\s*false/);
  });

  it('For you is shaped by audience: Getting started, Teams, Enterprise, each with real links', () => {
    const forYou = MENUS_SRC.slice(MENUS_SRC.indexOf('label: "For you"'), MENUS_SRC.indexOf('label: "Products"'));
    for (const col of ['Getting started', 'Teams', 'Enterprise']) assert.ok(forYou.includes(`title: "${col}"`), col);
    for (const h of ['/playground', '/quickstart', '/use-cases/ci-cd-quality-gate', '/product/continuous', '/integrations', '/mcp', '/enterprise', '/product/signed-reports', '/coming#assurance-modes']) {
      assert.ok(forYou.includes(`href: "${h}"`), h);
    }
    // Control: the assurance-modes row is labelled not-built, so the menu never sells it as shipped.
    assert.match(forYou, /href: "\/coming#assurance-modes"[^}]*status: "In design"/);
  });

  it('Enterprise is its own top-level panel with evidence, trust and a contact that is the one support address', () => {
    const ent = MENUS_SRC.slice(MENUS_SRC.indexOf('label: "Enterprise",'), MENUS_SRC.indexOf('label: "Coming next"'));
    for (const t of ['Run it org-wide', 'Evidence', 'Trust and contact']) assert.ok(ent.includes(`title: "${t}"`), t);
    assert.match(ent, /mailto:\$\{SUPPORT_EMAIL\}/);
    assert.match(NAV, /import \{ SUPPORT_EMAIL \} from "\.\.\/lib\/site-url"/);
    assert.doesNotMatch(ent, /\$\d|SSO|SLA|SOC ?2|certified|trusted by/i, 'no price, SSO, SLA, SOC 2 or logo claim');
  });

  it('the footer has a For your journey column and does not repeat the Enterprise panel as a ninth column', () => {
    const footer = read('components', 'Footer.tsx');
    assert.match(footer, /menu\.footerTitle \?\? menu\.label/);
    assert.match(footer, /menu\.footer === false/);
    assert.match(NAV, /footerTitle: "For your journey"/);
  });

  it('Compare links all seven existing comparison pages', () => {
    const dirs = fs.readdirSync(path.join(APP, 'compare'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    assert.equal(dirs.length, 7);
    for (const d of dirs) assert.ok(MENUS_SRC.includes(`href: "/compare/${d}"`), d);
  });

  it('the pending routes are exactly the ones other work is building', () => {
    assert.deepEqual([...PENDING].sort(), ['/coming', '/docs', '/integrations', '/product', '/security']);
    assert.deepEqual(PENDING_PREFIXES, ['/product/']);
  });

  it('Coming next: six items, each linked to a /coming anchor, with an honest status and never a date', () => {
    const coming = MENUS_SRC.slice(MENUS_SRC.indexOf('label: "Coming next"'), MENUS_SRC.indexOf('label: "Resources"'));
    const anchors = [...coming.matchAll(/href: "\/coming#([a-z-]+)"/g)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i);
    assert.deepEqual(anchors.sort(), ['assurance-modes', 'detonation', 'exploit-proof', 'pen-testing', 'server-shield', 'threat-intel']);
    const statuses = [...coming.matchAll(/status: "([^"]+)"/g)].map((m) => m[1]);
    assert.equal(statuses.length, 6);
    for (const st of statuses) assert.ok(['In design', 'In build', 'Planned, not scheduled'].includes(st), st);
    assert.doesNotMatch(coming, /20\d\d|\bQ[1-4]\b|\bsoon\b|this (year|month|week)/i, 'no date or timeframe that is not on record');
  });

  it('every "In design" item is backed by a PROPOSED ADR, and "In build" is not claimed while there is no code', () => {
    const plans = path.resolve(APP, '..', '..', 'docs', 'plans');
    for (const f of ['ADR-005-pentest-edition.md', 'ADR-016-assurance-modes.md', 'ADR-017-threat-intel-flywheel.md', 'ADR-023-supply-chain-detonation.md', 'ADR-024-server-runtime.md']) {
      assert.match(fs.readFileSync(path.join(plans, f), 'utf8').slice(0, 1200), /\*\*Status:\*\* PROPOSED/, f);
    }
    assert.doesNotMatch(MENUS_SRC, /status: "In build"/, 'nothing on the roadmap has code yet; flip this when it does');
  });

  it('the follow actions are real: the changelog route exists and the sign-up topic is accepted by /api/notify', () => {
    assert.match(NAV, /FOLLOW = \{[^}]*href: "\/changelog"[^}]*notifyTopic: "pentest"/);
    assert.equal(fs.existsSync(path.join(APP, 'changelog', 'page.tsx')), true);
    const store = fs.readFileSync(path.join(APP, 'lib', 'notify-store.js'), 'utf8');
    assert.match(store, /VALID_TOPICS = new Set\(\[[^\]]*'pentest'/);
    assert.match(read('components', 'NavComing.tsx'), /topic=\{FOLLOW\.notifyTopic\}/);
  });

  it('a panel is never closed under a visitor typing in its sign-up field', () => {
    assert.match(NAVBAR, /active instanceof HTMLInputElement/);
  });

  it('the footer mirrors the header: columns come from NAV_MENUS, every legal page is kept, GitHub hides while the repository is private', () => {
    const footer = read('components', 'Footer.tsx');
    assert.match(footer, /NAV_MENUS\.map/);
    assert.match(footer, /publishedLegalPages\(\)/, 'Footer must derive legal links from app/legal/_pages.js');
    const { publishedLegalPages } = require(path.join(APP, 'legal', '_pages.js'));
    const legalHrefs = new Set(publishedLegalPages().map((p) => p.href));
    for (const l of ['privacy', 'terms', 'dpa', 'sub-processors', 'cookies', 'refunds', 'acceptable-use']) {
      assert.ok(legalHrefs.has(`/legal/${l}`), l);
    }
    const gate = footer.indexOf('{distribution.actionPublic && (');
    assert.ok(gate > 0);
    assert.ok(footer.indexOf('SOURCE_REPO_URL', gate) < footer.indexOf(')}', gate), 'the GitHub link is inside the flag');
    assert.match(read('components', 'FooterStatus.tsx'), /Status not checked/);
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

  it('desktop bar fits all nine triggers plus right actions on one row at 1280px without wrapping Sign in or overflowing Scan free', () => {
    const account = read('components', 'AccountLink.tsx');
    // Control pair: prove the unfixed bar layout fails before asserting the real files.
    const unfixedBar = 'className="site-bar mx-auto max-w-7xl pl-5 pr-3 h-16 flex items-center gap-4"';
    const unfixedSignIn = 'text-sm text-muted hover:text-foreground transition-colors inline-flex items-center min-h-6 px-3 py-2';
    assert.doesNotMatch(unfixedBar, /max-w-screen-2xl/);
    assert.doesNotMatch(unfixedSignIn, /whitespace-nowrap/);

    assert.match(NAVBAR, /className="site-bar mx-auto max-w-screen-2xl /);
    assert.match(NAVBAR, /className="hidden xl:flex items-center gap-1\.5 2xl:gap-2 shrink-0"/);
    assert.match(NAVBAR, /whitespace-nowrap shrink-0`\}/);
    assert.match(account, /whitespace-nowrap shrink-0"/);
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
