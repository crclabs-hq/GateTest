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
//      - the homepage, website/app/page.tsx, whose numbers plate is
//        components/home/HomeNumbers.tsx reading components/home/home-data.ts.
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
const HOME_DIR = path.join(ROOT, 'website', 'app', 'components', 'home');
const HOME_DATA_PATH = path.join(HOME_DIR, 'home-data.ts');
const NUMBERS_PATH = path.join(HOME_DIR, 'HomeNumbers.tsx');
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

// The `big:` of each figure in the numbers plate's `figures` array (HomeNumbers.tsx).
function numbersValues(src) {
  const start = src.indexOf('const figures');
  assert.ok(start !== -1, 'website/app/components/home/HomeNumbers.tsx lists its figures');
  const block = src.slice(start, src.indexOf('];', start));
  return [...block.matchAll(/\{ big: (`[^`]*`|[^,\n{}`]+),\s*text: ("[^"]*"|`[^`]*`)/g)].map((m) => ({ value: m[1].trim(), label: m[2].slice(1, -1) }));
}

// Every figure of every `<SceneFigures ... figures={[...]}` band in page.tsx.
function sceneValues(src) {
  return [...src.matchAll(/figures=\{\[([\s\S]*?)\]\}/g)].flatMap(([, block]) =>
    [...block.matchAll(/\{ value: (`[^`]*`|"[^"]*"|[^,\n{}`"]+), label: ("[^"]*"|`[^`]*`)/g)].map((m) => ({ value: m[1].trim(), label: m[2].slice(1, -1) })));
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

  it('the homepage (app/page.tsx -> components/home) reads every stat from site-stats.json', () => {
    const home = fs.readFileSync(HOME_PATH, 'utf8');
    assert.match(home, /<HomeNumbers\s*\/>/, 'page.tsx renders the numbers plate (HomeNumbers)');
    // The real chain: page.tsx -> HomeNumbers.tsx -> home-data.ts -> site-stats.json.
    const data = fs.readFileSync(HOME_DATA_PATH, 'utf8');
    assert.match(data, /^import siteStats from "\.\.\/\.\.\/data\/site-stats\.json";$/m, 'home-data.ts must import the generated stats JSON');
    assert.match(data, /export const QUICK_CHECKS = siteStats\.suites\.quick;/, 'the quick-suite count must be suites.quick from the JSON');
    assert.match(data, /export const CHECKS = TOTAL_MODULES;/, 'the check count must be the one TOTAL_MODULES definition');
    const nums = fs.readFileSync(NUMBERS_PATH, 'utf8');
    assert.match(nums, /from "\.\/home-data"/, 'HomeNumbers imports its figures from home-data');
    const values = numbersValues(nums);
    assert.ok(values.length >= 4, `the numbers plate lists its stats (found ${values.length})`);
    for (const { value, label } of values) {
      if (/^"[A-Za-z]/.test(value)) continue; // a word ("Offline"), not a number
      assert.doesNotMatch(value, /^["'`]?\d/, `"${label}" must be read from a data file, not typed: value: ${value}`);
    }
    const tests = values.find((v) => /tests passing/.test(v.label));
    assert.ok(tests, 'the plate shows the tests-passing stat');
    assert.match(tests.value, /^TESTS_PASSING$/, `tests passing must render tests.displayPassing from the JSON via TESTS_PASSING, not ${tests.value}`);
    if (tests.value === 'TESTS_PASSING') assert.match(data, /export const TESTS_PASSING = siteStats\.tests\.displayPassing;/, 'tests passing must be tests.displayPassing from the JSON');
    // The module count is on page.tsx's SceneFigures bands (00d60f34d): still the modules.total read above.
    const band = sceneValues(home);
    assert.ok(band.length >= 4, `the SceneFigures bands list their figures (found ${band.length})`);
    assert.match(home, /^import \{[^}]*\bCHECKS\b[^}]*\} from "\.\/components\/home\/home-data";$/m, 'page.tsx reads CHECKS from home-data');
    const mods = band.find((v) => v.label === 'checks in one gate');
    assert.ok(mods && mods.value === 'CHECKS', 'the band\'s module count is the modules.total read above, via CHECKS');
    for (const { value, label } of band) {
      if (label === 'answers on every report: passed, found, not checked') continue; // the label lists the three it counts
      assert.doesNotMatch(value, /^["'`]?\d/, `"${label}" must be read from a data file, not typed: value: ${value}`);
    }
    assert.doesNotMatch(nums.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''), TYPED_COUNT, 'HomeNumbers.tsx must not type a test or module count in a string: read it from home-data');
    for (const f of [HOME_PATH, ...fs.readdirSync(HOME_DIR).filter((n) => n.endsWith('.tsx')).map((n) => path.join(HOME_DIR, n))]) {
      assert.doesNotMatch(typedText(fs.readFileSync(f, 'utf8')), TYPED_COUNT, `${path.relative(ROOT, f)} must not type a test or module count: read it from site-stats.json`);
    }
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
