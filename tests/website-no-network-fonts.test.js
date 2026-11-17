// =============================================================================
// WEBSITE NO-NETWORK FONTS — the build must never fetch a font at build time.
// =============================================================================
// Issue #684: `website/app/layout.tsx` imported Bricolage Grotesque via
// next/font/google, so `next build` fetched the font CSS and files from
// Google over the network. On 22 Sep 2026 16:06Z that fetch failed in CI
// ("Module not found: Can't resolve
// '@vercel/turbopack-next/internal/font/google/font'") and the production
// box froze mid-deploy at the same minute. The font is now self-hosted from
// website/public/fonts (next/font/local) — this test is the tripwire that
// keeps a next/font/google import from ever reappearing under website/.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WEBSITE_DIR = path.join(ROOT, 'website');

const SKIP_DIRS = new Set(['node_modules', '.next', 'out', 'coverage']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (/\.(tsx?|jsx?|mjs|cjs)$/.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

describe('website build never fetches a font over the network', () => {
  it('no file under website/ imports next/font/google', () => {
    const files = walk(WEBSITE_DIR);
    const offenders = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('next/font/google')) {
        offenders.push(path.relative(ROOT, file));
      }
    }
    assert.deepStrictEqual(
      offenders,
      [],
      `next/font/google reappeared in: ${offenders.join(', ')}. ` +
        'Self-host the font under website/public/fonts and load it with ' +
        'next/font/local instead (issue #684 — a Google Fonts fetch failure ' +
        'at build time froze production deploys).'
    );
  });

  it('website/app/layout.tsx loads the fonts via next/font/local', () => {
    const layout = fs.readFileSync(path.join(WEBSITE_DIR, 'app', 'layout.tsx'), 'utf8');
    assert.match(
      layout,
      /from ["']next\/font\/local["']/,
      'layout.tsx should import next/font/local for the self-hosted fonts'
    );
  });

  it('the self-hosted Schibsted Grotesk and Geist Mono files, the OFL text and the README exist', () => {
    const fontsDir = path.join(WEBSITE_DIR, 'public', 'fonts');
    assert.ok(fs.existsSync(fontsDir), 'website/public/fonts is missing');
    const files = fs.readdirSync(fontsDir);
    for (const f of ['schibsted-grotesk-latin-400-600.woff2', 'geist-mono-latin.woff2']) {
      assert.ok(files.includes(f), `website/public/fonts/${f} is missing`);
      // A real WOFF2 starts with the magic bytes "wOF2".
      const head = fs.readFileSync(path.join(fontsDir, f)).subarray(0, 4).toString('latin1');
      assert.strictEqual(head, 'wOF2', `${f} is not a WOFF2 file`);
    }
    assert.ok(
      files.includes('schibsted-grotesk-OFL.txt'),
      'schibsted-grotesk-OFL.txt is missing: the licence text must ship beside the font'
    );
    assert.ok(
      files.includes('README.md'),
      'website/public/fonts/README.md is missing — it must document the font license and source URL'
    );
    const readme = fs.readFileSync(path.join(fontsDir, 'README.md'), 'utf8');
    assert.match(readme, /Open Font License|OFL/i, 'README.md must note the font license');
    assert.match(readme, /Schibsted Grotesk/, 'README.md must document Schibsted Grotesk');
  });

  it('layout.tsx loads exactly those files as --font-sans, --font-display and --font-mono', () => {
    const layout = fs.readFileSync(path.join(WEBSITE_DIR, 'app', 'layout.tsx'), 'utf8');
    assert.match(layout, /schibsted-grotesk-latin-400-600\.woff2/);
    assert.match(layout, /geist-mono-latin\.woff2/);
    for (const v of ['--font-sans', '--font-display', '--font-mono']) {
      assert.ok(layout.includes(`variable: "${v}"`), `layout.tsx does not expose ${v}`);
    }
  });

  it('the retired display face is gone: no file, no reference, no heavy weight on Schibsted', () => {
    const fontsDir = path.join(WEBSITE_DIR, 'public', 'fonts');
    assert.ok(!fs.existsSync(path.join(fontsDir, 'bricolage-grotesque-latin-600-800.woff2')));
    const layout = fs.readFileSync(path.join(WEBSITE_DIR, 'app', 'layout.tsx'), 'utf8');
    assert.doesNotMatch(layout, /bricolage/i);
    // DESIGN.md section 3: the text face is declared 400 to 600 only.
    assert.match(layout, /weight: "400 600"/);
  });

  it('website/app/admin/layout.tsx loads the admin faces (Schibsted Grotesk, Geist Mono) via next/font/local, and the README documents every font file', () => {
    const adminLayout = fs.readFileSync(path.join(WEBSITE_DIR, 'app', 'admin', 'layout.tsx'), 'utf8');
    assert.match(adminLayout, /from ["']next\/font\/local["']/);
    const fontsDir = path.join(WEBSITE_DIR, 'public', 'fonts');
    for (const file of ['schibsted-grotesk-latin-400-600.woff2', 'geist-mono-latin.woff2']) {
      assert.ok(fs.existsSync(path.join(fontsDir, file)), `${file} is not under website/public/fonts`);
      assert.ok(adminLayout.includes(`public/fonts/${file}`), `admin/layout.tsx does not load ${file}`);
    }
    const readme = fs.readFileSync(path.join(fontsDir, 'README.md'), 'utf8');
    const undocumented = fs.readdirSync(fontsDir).filter((f) => f.endsWith('.woff2') && !readme.includes(f));
    assert.deepStrictEqual(undocumented, [], 'every self-hosted .woff2 must be named in public/fonts/README.md with its source and licence');
    assert.match(readme, /Schibsted/, 'README.md must document Schibsted Grotesk');
  });
});
