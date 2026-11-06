const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const NoSlopModule = require('../src/modules/no-slop');

const FIX = path.join(__dirname, 'fixtures', 'noslop-social-proof');
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf-8');

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-noslop-proof-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** Findings of invented-social-proof for one file's content. */
async function proof(rel, content) {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  const checks = [];
  const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
  await new NoSlopModule().run(result, { projectRoot: tmp });
  return checks.filter((c) => c.name.startsWith(`noSlop:invented-social-proof:${rel}:`));
}

describe('noSlop - invented-social-proof fires on the Zoobicon pages', () => {
  it('fires: star glyph + rating + review count in a trust strip', async () => {
    const f = await proof('site/index.html', fixture('zoobicon-trust-strip.html'));
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'warning');
    assert.match(f[0].message, /star rating with a review count/);
  });
  it('fires: the tag-split trust bar (star in one span, count in the next)', async () => {
    const f = await proof('site/index.html', fixture('zoobicon-trust-bar.html'));
    assert.strictEqual(f.length, 1);
  });
  it('fires: a literal five-star testimonial row', async () => {
    const f = await proof('site/index.html', fixture('zoobicon-testimonial.html'));
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /five star glyphs/);
  });
  it('fires: trusted-by count, happy-customers count, rating out of 5', async () => {
    assert.strictEqual((await proof('a.html', '<p>Trusted by 2,000+ customers</p>')).length, 1);
    assert.strictEqual((await proof('b.html', '<p>Join 500+ happy customers today</p>')).length, 1);
    assert.strictEqual((await proof('c.html', '<p>Rated 4.9/5 from 280 reviews</p>')).length, 1);
    assert.strictEqual((await proof('d.html', '<p>280+ reviews on Google</p>')).length, 1);
  });
  it('fires in JSX text with literals', async () => {
    const f = await proof('src/Hero.tsx', 'export const Hero = () => (\n  <p>★ 4.9 · 340+ reviews</p>\n);\n');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 2);
  });
});

describe('noSlop - invented-social-proof stays quiet (control pairs)', () => {
  it('quiet: "Trusted by couples" has no figure', async () => {
    assert.strictEqual((await proof('site/index.html', fixture('zoobicon-trusted-by-couples.html'))).length, 0);
  });
  it('quiet: the data-driven twin of the trust strip and the five-star row', async () => {
    const jsx = 'export const R = ({ rating, count }) => (\n  <p>★ {rating} · {count}+ reviews</p>\n);\n';
    assert.strictEqual((await proof('src/R.tsx', jsx)).length, 0);
    const stars = "export const S = ({ n }) => <span>{'★'.repeat(n)}</span>;\n";
    assert.strictEqual((await proof('src/S.tsx', stars)).length, 0);
    const trusted = 'export const T = ({ n }) => <p>Trusted by {n}+ customers</p>;\n';
    assert.strictEqual((await proof('src/T.tsx', trusted)).length, 0);
    const i18n = "export const U = () => <p>{t('home.reviews')}</p>;\n";
    assert.strictEqual((await proof('src/U.tsx', i18n)).length, 0);
  });
  it('quiet: the same copy inside a JS string, a comment, or an HTML comment', async () => {
    assert.strictEqual((await proof('src/data.ts', "export const s = '★★★★★ 4.9 · 280+ reviews';\n")).length, 0);
    assert.strictEqual((await proof('src/c.ts', '// 280+ reviews on Google\nexport const x = 1;\n')).length, 0);
    assert.strictEqual((await proof('site/c.html', '<!-- ★★★★★ 4.9 · 280+ reviews -->\n<p>Hi</p>\n')).length, 0);
  });
  it('quiet: test, fixture-harness and mock paths and markdown', async () => {
    const text = fixture('zoobicon-trust-strip.html');
    assert.strictEqual((await proof('tests/page.html', text)).length, 0);
    assert.strictEqual((await proof('__tests__/page.html', text)).length, 0);
    assert.strictEqual((await proof('src/mocks/page.html', text)).length, 0);
    assert.strictEqual((await proof('docs/page.md', text)).length, 0);
  });
  it('quiet: a bare star legend with fewer than five glyphs and no figure', async () => {
    assert.strictEqual((await proof('site/index.html', '<p>Rate us ★ below</p>')).length, 0);
  });
  it('quiet: suppressed with no-slop-ok', async () => {
    const f = await proof('site/ok.html', '<!-- no-slop-ok: supplied by the owner -->\n<p>280+ reviews on Google</p>\n');
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop - invented-social-proof scope is said in the summary (Doctrine 6)', () => {
  it('Not checked clause names testimonials / ratings / review counts in JavaScript string literals', async () => {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/a.js'), 'const reviews = ["4.9 stars, 340+ reviews"];\n');
    const checks = [];
    const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
    await new NoSlopModule().run(result, { projectRoot: tmp });
    const s = checks.find((c) => c.name === 'noSlop:summary');
    assert.match(s.message, /Not checked:.*testimonials \/ ratings \/ review counts held in JavaScript string literals/);
    assert.strictEqual(checks.filter((c) => c.name.startsWith('noSlop:invented-social-proof:')).length, 0);
  });
});
