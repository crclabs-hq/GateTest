'use strict';

// IMAGERY SYSTEM (Craig 2026-11-24: "a lot of these pages are very blank ... it's just blue and white").
// Pins the one scene registry (website/app/components/visual/scenes.json):
//   - every scene has all three renditions on disk, each under the size budget;
//   - every scene has non-empty alt text (decorative backdrops still describe the render);
//   - the keys the pages rely on exist;
//   - the hero loads its picture with priority, and drift motion is switched off under reduced motion.
// Control: the same checker run over a directory with a file missing, and over an
// oversized file, reports the problem, so a green result is not silence.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const VISUAL = path.join(ROOT, 'website', 'app', 'components', 'visual');
const REG = JSON.parse(fs.readFileSync(path.join(VISUAL, 'scenes.json'), 'utf8'));
const IMAGES = path.join(ROOT, 'website', 'public', 'images', 'scenes');
const REQUIRED_KEYS = ['enterprise', 'teams', 'start', 'country', 'product', 'security', 'platform', 'resources'];

/** Returns a list of problems; empty means the registry and the images agree. */
function check(reg, dir) {
  const problems = [];
  for (const [key, scene] of Object.entries(reg.scenes)) {
    if (typeof scene.alt !== 'string' || scene.alt.trim() === '') problems.push(`${key}: empty alt text`);
    if (typeof scene.decorative !== 'boolean') problems.push(`${key}: decorative must be true or false`);
    if (!/^\d+% \d+%$/.test(scene.focal || '')) problems.push(`${key}: focal point must read "X% Y%"`);
    for (const width of reg.widths) {
      const file = path.join(dir, `${key}-${width}.webp`);
      if (!fs.existsSync(file)) { problems.push(`${key}: ${path.basename(file)} is missing`); continue; }
      const size = fs.statSync(file).size;
      if (size > reg.budgetBytes) problems.push(`${key}: ${path.basename(file)} is ${size} bytes, over the ${reg.budgetBytes} budget`);
    }
  }
  return problems;
}

describe('scene registry', () => {
  it('every scene has all renditions on disk, inside the size budget, with alt text', () => {
    assert.deepEqual(check(REG, IMAGES), []);
  });

  it('carries the keys the pages use, and the widths 960, 1600, 2400', () => {
    for (const k of REQUIRED_KEYS) assert.ok(REG.scenes[k], `scene "${k}" is registered`);
    assert.deepEqual(REG.widths, [960, 1600, 2400]);
    assert.ok(REG.budgetBytes <= 256000, 'budget stays at about 250 KB');
  });

  it('control: a missing file is reported', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenes-'));
    try {
      for (const f of fs.readdirSync(IMAGES)) fs.copyFileSync(path.join(IMAGES, f), path.join(dir, f));
      assert.deepEqual(check(REG, dir), []);
      fs.unlinkSync(path.join(dir, 'enterprise-1600.webp'));
      assert.deepEqual(check(REG, dir), ['enterprise: enterprise-1600.webp is missing']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('control: an oversized file and a blank alt are reported', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenes-'));
    try {
      for (const f of fs.readdirSync(IMAGES)) fs.copyFileSync(path.join(IMAGES, f), path.join(dir, f));
      fs.writeFileSync(path.join(dir, 'teams-960.webp'), Buffer.alloc(REG.budgetBytes + 1));
      const bad = { ...REG, scenes: { ...REG.scenes, start: { ...REG.scenes.start, alt: '  ' } } };
      const problems = check(bad, dir);
      assert.equal(problems.length, 2);
      assert.ok(problems.some((p) => p.includes('teams-960.webp') && p.includes('over the')));
      assert.ok(problems.some((p) => p === 'start: empty alt text'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scene components', () => {
  const read = (f) => fs.readFileSync(path.join(VISUAL, f), 'utf8');

  it('the hero image is the LCP: every page hero asks for priority, SceneBand stays lazy', () => {
    const app = path.join(VISUAL, '..', '..');
    for (const f of ['components/marketing/MarketingPage.tsx', 'for/page.tsx', 'for/[country]/page.tsx', 'product/page.tsx', 'product/ProductPage.tsx']) {
      const first = fs.readFileSync(path.join(app, f), 'utf8').match(/<SceneBackdrop\b[^>]*>/);
      assert.ok(first, `${f} renders no hero backdrop`);
      assert.match(first[0], /\bpriority\b/, f);
    }
    assert.doesNotMatch(read('SceneBand.tsx'), /\bpriority\b\s*[/>]/);
    assert.match(read('SceneImage.tsx'), /preload=\{priority\}/);
    assert.match(read('SceneImage.tsx'), /fetchPriority=\{priority \? "high"/);
    assert.match(read('SceneImage.tsx'), /\bfill\b/);
    assert.match(read('SceneImage.tsx'), /\bsizes=/);
  });

  it('drift motion and streaks are switched off under prefers-reduced-motion', () => {
    const css = read('scene.css');
    const block = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/);
    assert.ok(block, 'a reduced-motion block exists');
    assert.match(block[1], /scn-img[^}]*animation:\s*none/);
    assert.match(block[1], /atm\[data-v="streaks"\]::after[^}]*animation:\s*none/);
  });

  it('the scrim is light and the small copy carries its own backing, so the render keeps its gloss', () => {
    const css = read('scene.css');
    const first = css.match(/data-side="start"\] \{\s*background:\s*linear-gradient\(90deg, color-mix\(in srgb, var\(--ground-deep\) (\d+)%/);
    assert.ok(first && Number(first[1]) >= 70 && Number(first[1]) <= 85, 'the copy edge of the scrim is 70 to 85% navy, not a frame-wide darkening');
    assert.match(css, /\.scn-figs > div::before, \.scn-note::before \{[^}]*filter: blur/, 'figures and the note carry a feathered backing');
    assert.match(css, /\[class\*="-lede"\][^{]*::before \{[^}]*filter: blur/, 'hero copy carries a feathered backing');
  });

  it('uses design tokens only: no colour literal in the scene styles (control: the checker sees one)', () => {
    const literal = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
    assert.doesNotMatch(read('scene.css'), literal);
    assert.match('color: #fff', literal);
    assert.match('background: rgba(0,0,0,.1)', literal);
  });
});
