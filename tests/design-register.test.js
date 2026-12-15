'use strict';

/**
 * DESIGN.md section 0 (Craig 2026-11-29): every page has a design-register entry;
 * a new page enters only as approved (Craig sign-off, design frames, Higgsfield
 * images, 1440 and 390 shots); the pre-standard set never grows.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { imageUses, reusedImages, retiredSceneSources, scenesIn } = require('../scripts/lib/image-reuse');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const STATUSES = new Set(['approved', 'pre-standard', 'legal-document']);
const LEGAL_ROUTE = /^\/legal(?:\/|$|-compendium$)/;
const FRAMES = /^(https:\/\/www\.figma\.com\/(design|file|proto)\/[A-Za-z0-9]+|docs\/design\/frames\/[a-z0-9-]+\/)/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function entryProblems(page, e) {
  if (!e || !STATUSES.has(e.status)) return [`${page}: status must be approved, legal-document, or pre-standard`];
  if (e.status === 'legal-document') {
    const out = [];
    if (!LEGAL_ROUTE.test(page)) out.push(`${page}: legal-document status is only allowed for /legal/* or /legal-compendium routes`);
    if (e.approvedBy !== 'Craig') out.push(`${page}: approvedBy must be Craig`);
    if (!DATE.test(e.approvedAt || '')) out.push(`${page}: approvedAt must be YYYY-MM-DD`);
    if (e.template !== 'LegalDocument') out.push(`${page}: template must be LegalDocument`);
    return out;
  }
  if (e.status !== 'approved') return [];
  const out = [];
  if (e.approvedBy !== 'Craig') out.push(`${page}: approvedBy must be Craig`);
  if (!DATE.test(e.approvedAt || '')) out.push(`${page}: approvedAt must be YYYY-MM-DD`);
  if (!FRAMES.test(e.frames || '')) out.push(`${page}: frames must be a Figma URL or a docs/design/frames/<page>/ path`);
  if (!Array.isArray(e.higgsfield) || e.higgsfield.length === 0) out.push(`${page}: higgsfield images missing`);
  if (!e.shots || !e.shots['1440'] || !e.shots['390']) out.push(`${page}: 1440 and 390 shots missing`);
  return out;
}

function registerProblems(register, pagePaths) {
  const out = [];
  const pages = register.pages || {};
  for (const p of pagePaths) if (!pages[p]) out.push(`${p}: no design-register entry`);
  for (const p of Object.keys(pages)) if (!pagePaths.includes(p)) out.push(`${p}: in the register but not a page in site-inventory.json`);
  for (const [p, e] of Object.entries(pages)) out.push(...entryProblems(p, e));
  const pre = Object.values(pages).filter((e) => e && e.status === 'pre-standard').length;
  if (pre > register.preStandardCeiling) out.push(`pre-standard pages ${pre} exceed the ceiling ${register.preStandardCeiling}`);
  return out;
}

describe('design register (DESIGN.md section 0)', () => {
  const register = read('website/app/data/design-register.json');
  const pagePaths = read('website/app/data/site-inventory.json').entries.filter((e) => e.kind === 'page').map((e) => e.path);

  it('every page has an entry, every approved entry carries its evidence, pre-standard stays under its ceiling', () => {
    assert.deepEqual(registerProblems(register, pagePaths), []);
  });

  it('the pre-standard ceiling is no higher than the 113 pages live when the rule began', () => {
    assert.ok(register.preStandardCeiling <= 113, `ceiling ${register.preStandardCeiling} rose above 113`);
  });

  it('control: a new page entered as pre-standard breaks the ceiling', () => {
    const r = { ...register, pages: { ...register.pages, '/new-page': { status: 'pre-standard' } } };
    const problems = registerProblems(r, [...pagePaths, '/new-page']);
    assert.ok(problems.some((m) => m.includes('exceed the ceiling')), problems.join('\n'));
  });

  it('control: an approved entry without frames, Higgsfield or shots is refused; Figma or repo frames both pass', () => {
    assert.ok(entryProblems('/x', { status: 'approved', approvedBy: 'Craig', approvedAt: '2026-11-29' }).length >= 3);
    assert.deepEqual(entryProblems('/x', {
      status: 'approved', approvedBy: 'Craig', approvedAt: '2026-11-29',
      frames: 'https://www.figma.com/design/AbC123/packs',
      higgsfield: ['website/public/images/packs/plate-ai.webp'],
      shots: { 1440: 'docs/design/shots/packs-1440.png', 390: 'docs/design/shots/packs-390.png' },
    }), []);
    assert.deepEqual(entryProblems('/x', {
      status: 'approved', approvedBy: 'Craig', approvedAt: '2026-11-29', frames: 'docs/design/frames/packs/',
      higgsfield: ['website/public/images/packs/plate.webp'], shots: { 1440: 'a.png', 390: 'b.png' },
    }), []);
    assert.ok(entryProblems('/x', { status: 'approved', approvedBy: 'Craig', approvedAt: '2026-11-29', frames: 'wireframe.png', higgsfield: ['a'], shots: { 1440: 'a', 390: 'b' } }).some((m) => m.includes('frames')));
  });

  it('control: a page missing from the register is reported', () => {
    assert.ok(registerProblems(register, [...pagePaths, '/unregistered']).some((m) => m.startsWith('/unregistered')));
  });

  it('control: legal-document is allowed only for /legal/* and /legal-compendium with Craig sign-off and LegalDocument template', () => {
    const valid = { status: 'legal-document', approvedBy: 'Craig', approvedAt: '2026-12-15', template: 'LegalDocument' };
    assert.deepEqual(entryProblems('/legal/sla', valid), []);
    assert.deepEqual(entryProblems('/legal-compendium', valid), []);
    assert.ok(entryProblems('/pricing-new', valid).some((m) => m.includes('only allowed for /legal')));
    assert.ok(entryProblems('/product-new', valid).some((m) => m.includes('only allowed for /legal')));
    assert.ok(entryProblems('/legal-other', valid).some((m) => m.includes('only allowed for /legal')));
    assert.ok(entryProblems('/legal/sla', { status: 'legal-document', approvedAt: '2026-12-15', template: 'LegalDocument' }).some((m) => m.includes('approvedBy')));
    assert.ok(entryProblems('/legal/sla', { status: 'legal-document', approvedBy: 'Craig', template: 'LegalDocument' }).some((m) => m.includes('approvedAt')));
    assert.ok(entryProblems('/legal/sla', { status: 'legal-document', approvedBy: 'Craig', approvedAt: '2026-12-15' }).some((m) => m.includes('template')));
  });
});

function reuseProblems(reused, debt) {
  const out = [];
  for (const [id, files] of Object.entries(reused)) {
    const allowed = debt[id];
    if (!allowed) { out.push(`${id} is used twice (${files.join(', ')}): each picture belongs to one page`); continue; }
    for (const f of files) if (!allowed.includes(f)) out.push(`${id} gained a new use in ${f}: reuse debt only shrinks`);
  }
  return out;
}

describe('no picture twice (DESIGN.md section 0, rule 3)', () => {
  const register = read('website/app/data/design-register.json');
  const debt = register.imageReuseDebt || {};

  it('no new picture is reused, and no reused picture gains a use', () => {
    assert.deepEqual(reuseProblems(reusedImages(imageUses(ROOT)), debt), []);
  });

  it('the reuse debt never grows past the 11 pictures reused on 2026-11-29', () => {
    assert.ok(Object.keys(debt).length <= 11, `debt has ${Object.keys(debt).length} pictures`);
  });

  it('control: a picture on two files is refused; a template under [slug] counts as reuse', () => {
    assert.ok(reuseProblems({ 'image:x/a': ['a/page.tsx', 'b/page.tsx'] }, {}).length === 1);
    const one = new Map([['scene:t', ['website/app/for/[country]/page.tsx']]]);
    assert.ok('scene:t' in reusedImages(one));
    const single = new Map([['image:x/b', ['website/app/x/page.tsx']]]);
    assert.deepEqual(reusedImages(single), {});
  });

  it('control: a debt entry that gains a file is refused', () => {
    assert.ok(reuseProblems({ 'image:x/a': ['a.tsx', 'c.tsx'] }, { 'image:x/a': ['a.tsx', 'b.tsx'] }).some((m) => m.includes('gained')));
  });
});

describe('scene detection and retired sources', () => {
  const keys = new Set(['platform', 'security', 'product']);

  it('a scene is found as a JSX prop, an object property, a fallback and a SCENE_ lookup map', () => {
    assert.deepEqual([...scenesIn('<SceneBackdrop scene="platform" />', keys)], ['platform']);
    assert.deepEqual([...scenesIn('  hero: { scene: "security" },', keys)], ['security']);
    assert.deepEqual([...scenesIn('<X scene={MAP[k] ?? "product"} />', keys)], ['product']);
    const map = 'const SCENE_BY_PRODUCT = {\n  forensic: "security",\n  continuous: "platform",\n};\nconst label = "product";';
    assert.deepEqual([...scenesIn(map, keys)].sort(), ['platform', 'security']);
  });

  it('control: a scene-key word in ordinary copy is not a picture', () => {
    assert.deepEqual([...scenesIn('const title = "product";', keys)], []);
  });

  it('no scene moves onto a retired matte-era source; the list only shrinks', () => {
    const debt = read('website/app/data/design-register.json').retiredSourceDebt || [];
    const now = retiredSceneSources(ROOT);
    assert.deepEqual(now.filter((k) => !debt.includes(k)), []);
    assert.ok(debt.length <= 6, `retired-source debt has ${debt.length} scenes`);
  });
});
