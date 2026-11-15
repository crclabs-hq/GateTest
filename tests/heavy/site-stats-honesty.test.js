// =============================================================================
// SITE-STATS HONESTY LOCK
// =============================================================================
// The website displays testing statistics (tests passing, module count,
// self-scan green). These MUST come from a real, regenerated measurement —
// not a hand-typed literal that drifts. This suite pins the contract:
//
//   1. website/app/data/site-stats.json exists and is well-formed.
//   2. The displayed test count is an UNDER-statement of the real count
//      (rounded down — we never claim more tests than we have).
//   3. modules.total matches the live `gatetest --list` output.
//   4. The components that DISPLAY the stats consume the JSON (import it +
//      reference the fields) instead of hardcoding the numbers:
//      - the homepage hero and its numbers band, website/app/page.tsx.
//        This replaced components/Hero.tsx when the v2 homepage was promoted
//        (e2af2ab4, #719, removed `<Hero />` from page.tsx); the then-dead
//        Hero.tsx was deleted in 7e9d4660 (2026-10-08), and this test kept
//        reading it, so it failed with ENOENT on every heavy run since.
//      - the shared stat tiles, website/app/components/site/StatTiles.tsx,
//        which now renders tests.displayPassing (Hero.tsx's old BandStat job)
//        on /fixes, /changelog and /developers.
//
// If a future change re-hardcodes a stat in either, or the JSON goes
// stale relative to `--list`, this test fails — same safety-net pattern as
// marketing-claim-verification.test.js.
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const STATS_PATH = path.join(ROOT, 'website', 'app', 'data', 'site-stats.json');
const HOME_PATH = path.join(ROOT, 'website', 'app', 'page.tsx');
const TILES_PATH = path.join(ROOT, 'website', 'app', 'components', 'site', 'StatTiles.tsx');

// JSX text with every {expression} and tag removed: what is typed, not read.
function typedText(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\{[^{}]*\}/g, ' ')
    .replace(/<[^>]+>/g, ' ');
}
// A count typed next to what it counts: "12,700+ tests", "122 modules", "5,600+".
const TYPED_COUNT = /\b\d{1,3}(,\d{3})+\+?|\b\d+\+?\s+(tests?|modules|checks)\b/i;

// The `value:` of each object in the homepage's <Numbers items={[ … ]} />.
function numbersValues(src) {
  const start = src.indexOf('<Numbers');
  assert.ok(start !== -1, 'website/app/page.tsx renders the <Numbers> band');
  const block = src.slice(start, src.indexOf('/>', src.indexOf(']}', start)));
  return [...block.matchAll(/\{\s*value:\s*([^,]+),\s*label:\s*"([^"]*)"/g)].map((m) => ({ value: m[1].trim(), label: m[2] }));
}

describe('site-stats honesty lock', () => {
  it('site-stats.json exists and is well-formed', () => {
    assert.ok(fs.existsSync(STATS_PATH), 'website/app/data/site-stats.json must exist (run scripts/generate-site-stats.js)');
    const stats = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
    assert.ok(stats.tests && typeof stats.tests.passing === 'number', 'tests.passing must be a number');
    assert.ok(stats.modules && typeof stats.modules.total === 'number', 'modules.total must be a number');
    assert.ok(typeof stats.generatedAt === 'string', 'generatedAt must be present');
  });

  it('displayed test count is an under-statement of the real pass count', () => {
    const stats = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
    const shown = Number(String(stats.tests.displayPassing).replace(/[+,]/g, ''));
    assert.ok(Number.isFinite(shown), 'displayPassing must parse to a number');
    assert.ok(shown <= stats.tests.passing, `displayed ${shown} must be <= real ${stats.tests.passing}`);
    // Conservative claim should still be substantial (we run thousands of tests).
    assert.ok(stats.tests.passing >= 1000, 'we run thousands of tests — this should be >= 1000');
  });

  it('modules.total matches the live `gatetest --list` count', () => {
    const stats = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
    const out = execFileSync('node', [path.join(ROOT, 'bin', 'gatetest.js'), '--list'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    const liveCount = out.split('\n').filter((l) => /^\s{2,}[a-z]/i.test(l)).length;
    assert.strictEqual(stats.modules.total, liveCount, `site-stats says ${stats.modules.total} modules, --list shows ${liveCount} — regenerate with scripts/generate-site-stats.js`);
  });

  it('the homepage hero (app/page.tsx, which replaced Hero.tsx) reads every stat from site-stats.json', () => {
    const home = fs.readFileSync(HOME_PATH, 'utf8');
    assert.match(home, /^\uFEFF?import siteStats from "\.\/data\/site-stats\.json";$/m, 'page.tsx must import the generated stats JSON');
    assert.match(home, /const modules = siteStats\.modules\.total;/, 'the module count must be modules.total from the JSON');
    const values = numbersValues(home);
    assert.ok(values.length >= 4, `the numbers band lists its stats (found ${values.length})`);
    for (const { value, label } of values) {
      assert.doesNotMatch(value, /^["'`\d]/, `"${label}" must be read from a data file, not typed: value: ${value}`);
    }
    const tests = values.find((v) => /tests passing/.test(v.label));
    assert.ok(tests, 'the band shows the tests-passing stat');
    assert.match(tests.value, /^(siteStats\.tests\.(passing|displayPassing)|testsPassing)$/, `tests passing must render tests.passing or tests.displayPassing from the JSON, not ${tests.value}`);
    if (tests.value === 'testsPassing') assert.match(home, /const testsPassing = Number\(siteStats\.tests\.displayPassing\.replace/, 'testsPassing is parsed from the generated displayPassing');
    const mods = values.find((v) => /modules/.test(v.label));
    assert.ok(mods && mods.value === 'modules', 'the band\'s module count is the modules.total read above');
    assert.doesNotMatch(typedText(home), TYPED_COUNT, 'page.tsx must not type a test or module count — read it from site-stats.json');
  });

  it('StatTiles renders tests.displayPassing and modules.total from site-stats.json, never a typed count', () => {
    const tiles = fs.readFileSync(TILES_PATH, 'utf8');
    assert.match(tiles, /^import siteStats from "\.\.\/\.\.\/data\/site-stats\.json";$/m, 'StatTiles.tsx must import the generated stats JSON');
    assert.match(tiles, /const t = siteStats\.tests;/);
    assert.match(tiles, /const m = siteStats\.modules;/);
    assert.match(tiles, /\{ value: t\.displayPassing, label: "tests passing[^"]*" \}/, 'the tests tile must render tests.displayPassing from the JSON');
    assert.match(tiles, /\{ value: String\(m\.total\), label: "modules[^"]*" \}/, 'the modules tile must render modules.total from the JSON');
    // Every tile naming tests or modules reads its value from the JSON ("<30s quick scan" is a timing, not a count).
    for (const m of tiles.matchAll(/\{ value: ([^,]+), label: "([^"]*)"/g)) {
      if (/tests|modules/.test(m[2])) assert.match(m[1], /^(t|m)\.|^String\(m\./, `"${m[2]}" must be read from site-stats.json, not ${m[1]}`);
    }
    assert.doesNotMatch(typedText(tiles), TYPED_COUNT);
  });
});
