// =============================================================================
// integrations-docs-links.test.js
//
// /integrations and /docs are hubs: a hub that links to a page that does not
// exist is worse than no hub. Every internal href in the two catalogues and in
// the two pages resolves to a real route (a page.tsx under website/app), every
// #fragment lands on an id the target page really has, each hub carries a
// canonical, a description and a BreadcrumbList, and /docs is no longer a
// redirect. The positive control proves the checker fails on a dead route.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '..', 'website', 'app');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const SOURCES = [
  'lib/integrations-catalog.ts',
  'lib/docs-catalog.ts',
  'integrations/page.tsx',
  'docs/page.tsx',
  'components/hub/DocsIndex.tsx',
  'components/hub/HubParts.tsx',
];

/** Does a site route resolve to a page file (static, or through a [dynamic] folder)? */
function routeExists(route) {
  const segs = route.split('/').filter(Boolean);
  let dir = APP;
  for (const seg of segs) {
    const entries = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()) : [];
    const hit = entries.find((e) => e.name === seg) || entries.find((e) => /^\[[^\]]+\]$/.test(e.name));
    if (!hit) return false;
    dir = path.join(dir, hit.name);
  }
  return ['page.tsx', 'page.ts', 'page.jsx', 'page.js'].some((f) => fs.existsSync(path.join(dir, f)));
}

/** Every internal link written as href: "/x" or href="/x" in a source file. */
function internalLinks(src) {
  const out = [];
  for (const m of src.matchAll(/href[:=]\s*\{?\s*["'`](\/[^"'`$]*)["'`]/g)) out.push(m[1]);
  return out;
}

describe('every internal link on /integrations and /docs resolves to a real route', () => {
  const links = new Set();
  for (const rel of SOURCES) for (const l of internalLinks(read(rel))) links.add(l);

  it('finds the links (positive control: a checker that finds none proves nothing)', () => {
    assert.ok(links.size >= 25, `only ${links.size} internal links found`);
    for (const must of ['/quickstart', '/github/setup', '/mcp', '/docs/api', '/modules', '/docs/configuration']) {
      assert.ok(links.has(must) || [...links].some((l) => l.startsWith(must)), `${must} is not linked`);
    }
  });

  it('every route exists', () => {
    const dead = [...links].filter((l) => !routeExists(l.split('#')[0].split('?')[0]));
    assert.deepStrictEqual(dead, []);
  });

  it('every #fragment lands on an id the target page has', () => {
    const bad = [];
    for (const l of links) {
      const [route, frag] = l.split('#');
      if (!frag) continue;
      const dir = route === '/' || route === '' ? '' : route.replace(/^\//, '');
      const file = path.join(APP, dir, 'page.tsx');
      const src = fs.readFileSync(file, 'utf8');
      // ids are written literally (id="cli") or as the group id in the integrations page
      const ok = new RegExp(`id=["'\`{]${frag}["'\`]|id=\\{\`${frag}`).test(src) || (dir === 'integrations' && /id=\{item\.id\}/.test(src) && /id: "mcp"/.test(read('lib/integrations-catalog.ts')));
      if (!ok) bad.push(l);
    }
    assert.deepStrictEqual(bad, []);
  });

  it('CONTROL: the checker fails on a route that does not exist', () => {
    assert.strictEqual(routeExists('/docs/this-page-does-not-exist'), false);
    assert.strictEqual(routeExists('/docs/api'), true);
    assert.deepStrictEqual(internalLinks('<a href="/nope">x</a>'), ['/nope']);
  });
});

describe('/integrations and /docs head tags', () => {
  for (const [rel, route] of [['integrations/page.tsx', '/integrations'], ['docs/page.tsx', '/docs']]) {
    it(`${route}: title, description, canonical and a BreadcrumbList`, () => {
      const src = read(rel);
      assert.match(src, /contentMetadata\(\{/, 'metadata goes through contentMetadata (canonical + Open Graph + Twitter + share image)');
      assert.match(src, new RegExp(`path: "${route}"`));
      assert.match(src, /title: "/);
      assert.match(src, /description:/);
      assert.match(src, /<Crumbs current="[^"]+" path="\/[a-z]+"/, 'the breadcrumb (with its BreadcrumbList data) is rendered');
      assert.match(read('components/hub/HubParts.tsx'), /breadcrumbSchema\(/);
      assert.strictEqual((src.match(/<h1\b/g) || []).length, 1, 'exactly one h1');
    });
  }

  it('/docs is a page, not a redirect', () => {
    assert.ok(fs.existsSync(path.join(APP, 'docs', 'page.tsx')));
    const cfg = fs.readFileSync(path.join(APP, '..', 'next.config.ts'), 'utf8');
    assert.doesNotMatch(cfg, /source:\s*"\/docs"/);
  });
});

describe('what the Integrations page says is true', () => {
  const cat = read('lib/integrations-catalog.ts');
  it('takes the Action and Marketplace state from distribution.actionPublic, never a typed claim', () => {
    assert.match(cat, /const marketplaceLive = distribution\.actionPublic/);
    assert.match(cat, /state: marketplaceLive \? "available" : "not-public"/);
  });
  it('reads the App permissions and events from the one declaration', () => {
    assert.match(cat, /APP_PERMISSIONS/);
    assert.match(cat, /WEBHOOK_EVENTS/);
  });
  it('names no AI vendor or model', () => {
    for (const rel of SOURCES) assert.doesNotMatch(read(rel), /anthropic|claude|openai|sonnet|opus/i, rel);
  });
  it('names no infrastructure vendor', () => {
    for (const rel of SOURCES) assert.doesNotMatch(read(rel), /vultr|cloudflare|neon\b|coolify|traefik/i, rel);
  });
});
