'use strict';

// SITE FACTS — factual guards on public website copy.
//   - Full is not "All modules" (it is the engine's `full` suite, generated count).
//   - The retired tier name "nuclear suite" is not customer prose.
//   - Module display labels: acronyms upper-case, no vendor name.
//   - Generated text (changelog) never names an AI vendor.
// Each guard has a control: the shape it forbids is shown to fire first.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const { moduleLabel, publicModuleName } = require(path.join(APP, 'lib', 'module-label.js'));
const { namesAnAiVendor } = require(path.join(APP, 'lib', 'public-copy-filter.js'));
const { FORBIDDEN } = require('./helpers/vendor-names');

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next') continue;
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) walk(full, out);
    else if (/\.(tsx?|js)$/.test(name)) out.push(full);
  }
  return out;
}
const SKIP = /^(api|admin|wp|dashboard|account)[\\/]/;
function proseLines(visit) {
  for (const f of walk(APP)) {
    const rel = path.relative(APP, f);
    if (SKIP.test(rel)) continue;
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      visit(rel, i + 1, line);
    });
  }
}

const FULL_ALL = /\bfull\b[^\n]*\ball\b[^\n]{0,24}\bmodules\b|\bfull:\s*"All"|\bscanFix:\s*"All"/i;
const FULL_ALL_ALLOWED = /All modules (&rarr;|→)|>All modules<|nav|Full scan[^\n]*runs? the \$\{/;

describe('Full is the generated suite size, never "All modules"', () => {
  it('control: the shapes that were on the site are caught', () => {
    for (const s of ['{ name: "Full", price: "$99", blurb: "All modules — scan only" }', 'full: "All", scanFix: "All"', 'Full  All ${MODULE_COUNT} modules — scan only']) {
      assert.match(s, FULL_ALL, s);
    }
    assert.doesNotMatch('Full scan runs 91 of 124 modules', FULL_ALL);
  });

  it('no page says Full runs all modules', () => {
    const bad = [];
    proseLines((rel, n, line) => {
      if (FULL_ALL.test(line) && !FULL_ALL_ALLOWED.test(line)) bad.push(`${rel}:${n}: ${line.trim().slice(0, 110)}`);
    });
    assert.deepEqual(bad, []);
  });

  // The country pages show plans through PaidPlans (names and prices from the tier table, no module count typed).
  it('the tier tables import the Full count instead of typing it', () => {
    for (const rel of ['components/howitworks/TierTable.tsx', 'regulation/[slug]/page.tsx']) {
      assert.match(fs.readFileSync(path.join(APP, rel), 'utf8'), /FULL_SCAN_MODULES/, rel);
    }
  });
});

describe('the retired tier name is not customer prose', () => {
  it('control: the old phrasing is caught', () => {
    assert.match('part of the deeper nuclear suite', /nuclear suite/i);
  });
  it('"nuclear suite" appears only where a literal CLI command is shown', () => {
    const bad = [];
    proseLines((rel, n, line) => {
      if (/nuclear suite/i.test(line) && !/--suite nuclear/.test(line)) bad.push(`${rel}:${n}: ${line.trim().slice(0, 110)}`);
    });
    assert.deepEqual(bad, []);
  });
});

describe('module display labels', () => {
  it('acronyms stay upper-case (control: the plain rule would have said "Ai Guardrails")', () => {
    assert.equal(moduleLabel('aiGuardrails'), 'AI Guardrails');
    assert.equal(moduleLabel('aiHallucination'), 'AI Hallucination');
    assert.equal(moduleLabel('tlsSecurity'), 'TLS Security');
    assert.equal(moduleLabel('ssrf'), 'SSRF');
    assert.equal(moduleLabel('liveXss'), 'Live XSS');
    assert.equal(moduleLabel('wpPluginCveCheck'), 'WP Plugin CVE Check');
    assert.equal(moduleLabel('moneyFloat'), 'Money Float');
    assert.equal(moduleLabel('syntax'), 'Syntax validation');
    assert.equal(moduleLabel('secrets'), 'Secrets', 'the plain humaniser still applies where no customer wording is set');
  });

  it('no registered module renders a vendor name; the engine id is unchanged', () => {
    const reg = fs.readFileSync(path.join(ROOT, 'src', 'core', 'registry.js'), 'utf8');
    const names = [...reg.matchAll(/^\s{2}(\w+): '\.\.\/modules/gm)].map((m) => m[1]);
    assert.ok(names.length >= 124, 'control: the registry was read');
    assert.ok(names.includes('claudeCompliance'), 'control: the vendor-named id still exists');
    assert.match('claudeCompliance', /claude/i, 'control: the raw id does name the vendor');
    for (const n of names) {
      assert.doesNotMatch(moduleLabel(n), FORBIDDEN, `${n} -> ${moduleLabel(n)}`);
      assert.doesNotMatch(publicModuleName(n), FORBIDDEN, n);
    }
    assert.equal(moduleLabel('claudeCompliance'), 'AI Output Compliance');
  });

  it('module pages use the one label helper, not their own prettify', () => {
    for (const rel of ['modules/page.tsx', 'modules/[slug]/page.tsx']) {
      const s = fs.readFileSync(path.join(APP, rel), 'utf8');
      assert.match(s, /lib\/module-label/, rel);
      assert.doesNotMatch(s, /function prettify/, rel);
    }
  });
});

describe('generated changelog text is vendor-neutral', () => {
  it('namesAnAiVendor agrees with the copy guard on prose and also catches identifiers', () => {
    for (const s of ['Claude Code skills stage 1', 'uses CLAUDE_PROJECT_DIR', 'tests/claude-skills.test.js', 'Sonnet 5 on cheap paths']) {
      assert.ok(namesAnAiVendor(s), s);
    }
    for (const s of ['Engine: faster walker', 'Fix the sitemap', 'AI review of the diff']) assert.ok(!namesAnAiVendor(s), s);
    for (const s of ['Claude is here', 'anthropic outage']) assert.ok(FORBIDDEN.test(s) && namesAnAiVendor(s), s);
  });

  it('the generator drops such entries (control: a plain one stays)', () => {
    const { isChangelogWorthy } = require(path.join(ROOT, 'scripts', 'generate-changelog.js'));
    const entry = (title) => ({ title, areas: { website: 1 } });
    assert.equal(isChangelogWorthy(entry('Faster module walker')), true);
    assert.equal(isChangelogWorthy(entry('[GT-F.155] Claude Code skills stage 1: tests/claude-skills.test.js')), false);
  });

  it('the changelog page filters titles and shows the neutral module name', () => {
    const page = fs.readFileSync(path.join(APP, 'changelog', 'page.tsx'), 'utf8');
    // The page prints derived release notes (lib/release-notes.js), each passed through the vendor filter.
    assert.match(page, /buildReleaseNotes/);
    assert.match(fs.readFileSync(path.join(APP, 'lib', 'release-notes.js'), 'utf8'), /namesAnAiVendor\(t\)/);
    const data = JSON.parse(fs.readFileSync(path.join(APP, 'data', 'changelog.json'), 'utf8'));
    const shown = data.entries.filter((e) => !namesAnAiVendor(e.title));
    for (const e of shown) assert.doesNotMatch(e.title, FORBIDDEN, e.title);
  });
});

describe('a dated measurement stays labelled as one; one value for the test count', () => {
  const tiles = fs.readFileSync(path.join(APP, 'components', 'site', 'StatTiles.tsx'), 'utf8');
  it('the green-modules tile carries its date and its scanned-of-total scope', () => {
    assert.match(tiles, /m\.scanned\} of \$\{m\.total\} modules scanned/);
    assert.match(tiles, /measured \$\{m\.greenMeasuredAt\.slice\(0, 10\)\}/);
    assert.match(tiles, /last measured/);
  });
  it('home and /developers render the same generated tests value', () => {
    // The glossy home page (2026-11-17) takes the value through home-data.ts and
    // shows the string as generated ("12,700+"); the old page stripped the digits
    // out of it and re-rendered a count. Same generated value, one source.
    const home = fs.readFileSync(path.join(APP, 'page.tsx'), 'utf8');
    const homeData = fs.readFileSync(path.join(APP, 'components', 'home', 'home-data.ts'), 'utf8');
    const numbers = fs.readFileSync(path.join(APP, 'components', 'home', 'HomeNumbers.tsx'), 'utf8');
    assert.match(homeData, /TESTS_PASSING = siteStats\.tests\.displayPassing;/);
    assert.match(numbers, /TESTS_PASSING/, 'the numbers plate renders it');
    assert.match(tiles, /t\.displayPassing/);
    for (const [name, src] of Object.entries({ home, homeData, numbers })) {
      assert.doesNotMatch(src, /siteStats\.tests\.passing\b/, `${name} must show the rounded-down value, never the raw count`);
    }
    // Control: the raw count is a different number from the one displayed.
    const stats = JSON.parse(fs.readFileSync(path.join(APP, 'data', 'site-stats.json'), 'utf8'));
    assert.notEqual(String(stats.tests.passing), stats.tests.displayPassing.replace(/\D/g, ''));
  });
});
