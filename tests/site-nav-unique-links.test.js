// The header nav (website/app/components/site-nav.ts NAV_MENUS) must not list
// the same destination twice in one menu, must resolve every internal href,
// and must put Merjax before GitHub wherever both appear in a menu.
// Doctrine 3: the checks have a synthetic failing input before they count.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '..', 'website', 'app');
const NAV = fs.readFileSync(path.join(APP, 'components', 'site-nav.ts'), 'utf8');
const SRC = NAV.slice(NAV.indexOf('export const NAV_MENUS'), NAV.indexOf('export const NAV_LINKS'));
const PENDING = JSON.parse(NAV.match(/PENDING_ROUTES: readonly string\[\] = (\[[^\]]*\])/)[1]);
const PREFIXES = JSON.parse(NAV.match(/PENDING_ROUTE_PREFIXES: readonly string\[\] = (\[[^\]]*\])/)[1]);

/** Split the menus source into { label, items: [{label, href}] } by top-level menu label. */
function parseMenus(src) {
  const starts = [...src.matchAll(/^ {4}label: "([^"]+)",$/gm)];
  return starts.map((m, i) => {
    let body = src.slice(m.index, i + 1 < starts.length ? starts[i + 1].index : src.length);
    // Column rows only: the feature card and the foot link may repeat a row on purpose.
    body = body.slice(0, body.search(/^ {4}featured:/m));
    // `cond ? { label, href } : { label, href }` renders one row, not two.
    body = body.replace(/^\s*: \{ label:.*$/gm, '');
    const items = [...body.matchAll(/label:\s*(?:"([^"]*)"|(\w+)),\s*href:\s*(?:"([^"]*)"|`[^`]*`|(\w+))/g)]
      .map((x) => ({ label: x[1] || x[2], href: x[3] }))
      .filter((x) => x.href && x.href.startsWith('/'));
    return { label: m[1], items };
  });
}

/** Hrefs that appear more than once in one list. */
function duplicates(hrefs) {
  const seen = new Set();
  const dup = new Set();
  for (const h of hrefs) (seen.has(h) ? dup : seen).add(h);
  return [...dup];
}

/** Is a Merjax entry placed before any GitHub entry? (true when one of them is absent). */
function merjaxFirst(labels) {
  const m = labels.findIndex((l) => /merjax/i.test(l));
  const g = labels.findIndex((l) => /github/i.test(l));
  return m === -1 || g === -1 || m < g;
}

function routeExists(href) {
  const clean = href.split('#')[0];
  if (PENDING.includes(clean) || PREFIXES.some((p) => clean.startsWith(p))) return true;
  const parts = clean.replace(/^\//, '').replace(/\/$/, '').split('/');
  let dir = APP;
  for (const part of parts) {
    if (part === '') break;
    const next = [part, `[${'slug'}]`, '[country]'].find((c) => fs.existsSync(path.join(dir, c)));
    if (!next) return false;
    dir = path.join(dir, next);
  }
  return fs.existsSync(path.join(dir, 'page.tsx')) || clean === '/';
}

const menus = parseMenus(SRC);

describe('site-nav: no duplicate links', () => {
  it('controls: a synthetic duplicate is caught, a clean list is not', () => {
    assert.deepEqual(duplicates(['/a', '/b', '/a']), ['/a']);
    assert.deepEqual(duplicates(['/a', '/b', '/c']), []);
    assert.equal(merjaxFirst(['GitHub App', 'Merjax']), false);
    assert.equal(merjaxFirst(['Merjax', 'GitHub App']), true);
    assert.equal(routeExists('/not-a-route'), false);
  });

  it('the parser sees every menu, including Solutions', () => {
    const solutions = menus.find((m) => m.label === 'Solutions');
    assert.ok(menus.length >= 7, `found ${menus.length} menus`);
    assert.ok(solutions && solutions.items.length >= 13, 'Solutions parsed with its items');
  });

  for (const menu of menus) {
    it(`"${menu.label}" lists each destination once`, () => {
      assert.deepEqual(duplicates(menu.items.map((i) => i.href)), []);
    });
    it(`"${menu.label}" puts Merjax before GitHub`, () => {
      assert.ok(merjaxFirst(menu.items.map((i) => i.label)));
    });
  }

  it('every internal href resolves to an app route', () => {
    const dead = menus.flatMap((m) => m.items).map((i) => i.href).filter((h) => !routeExists(h));
    assert.deepEqual(dead, []);
  });
});
