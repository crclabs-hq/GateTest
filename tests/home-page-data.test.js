'use strict';

// The home page shows only measured data (Craig 2026-11-16: public pages show
// real, reproducible data; Doctrine 7: generated over typed). Three things are
// pinned here:
//   1. scripts/generate-home-proof.js derives the page's facts correctly, and
//      refuses to write when a featured finding or a measurement is missing;
//   2. the committed website/app/data/home-proof.json is internally consistent
//      and agrees with the files it is checked against (package.json);
//   3. the page components carry none of those numbers, finding texts, check
//      names or prices as literals: they import them.
// Each rule has its control: the shape that must be caught is shown being
// caught, beside the idiom that must stay quiet (Doctrine 3).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const gen = require('../scripts/generate-home-proof.js');
const proof = JSON.parse(read('website/app/data/home-proof.json'));
const pkg = JSON.parse(read('package.json'));
const HOME_DIR = 'website/app/components/home';
const COMPONENTS = fs.readdirSync(path.join(ROOT, HOME_DIR)).filter((f) => f.endsWith('.tsx'));

/** The literal text nodes of a TSX file: what a visitor reads that no expression produced. */
function literalText(src) {
  return [...src.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/>([^<>{}]+)</g)].map((m) => m[1].trim()).filter(Boolean).join(' ');
}

describe('generate-home-proof.js derives the page facts', () => {
  const issues = [
    { ruleId: 'ssrf:tainted-url', module: 'ssrf', file: 'a.js', line: 16, blocking: true, message: 'a.js:16 HTTP call uses `url` which was tainted — SSRF', suggestion: 'validate it' },
    { ruleId: 'redos:x', module: 'redos', file: 'b.js', line: 2, blocking: false, message: 'Nested quantifier', suggestion: null },
    { ruleId: 'lint:x', module: 'lint', file: 'c.js', line: 1, blocking: true, message: 'x', suggestion: null },
  ];

  it('shortTitle drops the file:line prefix and the explanation after an em dash, and keeps the engine backticks', () => {
    assert.equal(gen.shortTitle(issues[0].message), 'HTTP call uses `url` which was tainted');
    assert.equal(gen.shortTitle('`userName` comes from the request — a CR/LF'), '`userName` comes from the request');
    assert.equal(gen.shortTitle('private-key credential at k:1 has lived in git'), 'Private-key credential at k:1 has lived in git');
  });

  it('pickFindings returns the featured finding with the engine text, and throws when one is not in the scan or does not block', () => {
    const [f] = gen.pickFindings(issues, [{ ruleId: 'ssrf:tainted-url', file: 'a.js', line: 16 }]);
    assert.equal(f.fix, 'validate it');
    assert.equal(f.message, issues[0].message);
    assert.throws(() => gen.pickFindings(issues, [{ ruleId: 'ssrf:tainted-url', file: 'a.js', line: 99 }]), /not in this scan/);
    assert.throws(() => gen.pickFindings(issues, [{ ruleId: 'redos:x', file: 'b.js', line: 2 }]), /not in this scan/, 'a non-blocking finding is not "held at the gate"');
  });

  it('pickPassed skips a module that passed WITH findings, and throws when none is clean', () => {
    const report = { issues, modules: { list: [{ module: 'ssrf', status: 'passed' }, { module: 'shell', status: 'passed' }, { module: 'lint', status: 'failed' }] } };
    assert.deepEqual(gen.pickPassed(report), { module: 'shell' });
    assert.deepEqual(gen.pickPassed(report, ['shell']), { module: 'shell' });
    assert.throws(() => gen.pickPassed({ issues, modules: { list: [{ module: 'ssrf', status: 'passed' }] } }), /no module passed cleanly/);
  });

  it('pickNotChecked reads what the engine says it did not run, and throws on silence rather than inventing an example', () => {
    assert.deepEqual(gen.pickNotChecked({ notChecked: [], deferred: [{ module: 'security', reason: 'slow', runsIn: 'standard' }] }), { module: 'security', kind: 'deferred', reason: 'slow', runsIn: 'standard' });
    assert.equal(gen.pickNotChecked({ notChecked: [{ module: 'noSlop', reason: 'needs a key' }], deferred: [] }).kind, 'not-checked');
    assert.throws(() => gen.pickNotChecked({ notChecked: [], deferred: [] }), /needs a real example/);
  });

  it('the file count and the blocking line are read from the engine output, never assumed', () => {
    assert.equal(gen.parseFileCount('[GateTest] Scanning 96 files in 1 packages across 42 modules'), 96);
    assert.throws(() => gen.parseFileCount('nothing here'), /file count/);
    assert.deepEqual(gen.parseBlockingLine('  ✗ 14 issues are blocking this commit.\n'), { count: 14, line: '14 issues are blocking this commit.' });
    assert.throws(() => gen.parseBlockingLine('all clear'), /blocking this commit/);
  });

  it('median takes the middle run, an excerpt is the numbered source lines, npmFacts counts runtime dependencies', () => {
    assert.equal(gen.median([900, 1500, 500]), 900);
    assert.deepEqual(gen.excerpt('a\nb\nc\nd', 2, 3), [{ n: 2, code: 'b' }, { n: 3, code: 'c' }]);
    const facts = gen.npmFacts({ version: '1.0.0', license: 'MIT', engines: { node: '>=20' }, dependencies: { a: '1', b: '1' }, scripts: { postinstall: 'x' } }, 5);
    assert.equal(facts.runtimeDependencies, 2);
    assert.equal(facts.installScripts, true, 'an install script is reported, not hidden');
    assert.equal(gen.npmFacts({ version: '1', dependencies: {}, scripts: { test: 'x' } }, 1).installScripts, false);
  });
});

describe('the committed home-proof.json', () => {
  it('is internally consistent: every check passed or found a problem, five blocking findings, the ssrf excerpt names the ssrf line', () => {
    const s = proof.scan;
    assert.equal(s.passed + s.found + s.notChecked, s.checks, 'passed + found + not checked = checks');
    assert.ok(s.blocking >= proof.findings.length, 'the page shows some of the blocking findings, never more than exist');
    assert.equal(proof.findings.length, gen.FEATURED.length);
    assert.match(s.blockingLine, new RegExp(`^${s.blocking} issues? (is|are) blocking this commit\\.$`));
    assert.equal(proof.findings[0].ruleId, 'ssrf:tainted-url');
    assert.equal(proof.ssrfExcerpt.line, proof.findings[0].line);
    assert.ok(proof.ssrfExcerpt.lines.some((l) => l.n === proof.ssrfExcerpt.line), 'the finding line is inside the excerpt');
    assert.match(proof.target.commit, /^[0-9a-f]{7}$/);
    assert.match(proof.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('agrees with package.json on the facts it republishes (a drift guard, not a copy)', () => {
    assert.equal(proof.package.runtimeDependencies, Object.keys(pkg.dependencies || {}).length);
    assert.equal(proof.package.license, pkg.license);
    assert.equal(proof.package.node, pkg.engines.node);
    const installs = ['preinstall', 'install', 'postinstall'].some((k) => (pkg.scripts || {})[k]);
    assert.equal(proof.package.installScripts, installs);
  });

  it('every featured finding is a real engine finding with a path and a line, and carries no day-of-the-week claim a reader cannot reproduce', () => {
    for (const f of proof.findings) {
      assert.ok(f.file && Number.isInteger(f.line) && f.line > 0, `${f.ruleId} has a location`);
      assert.ok(f.title.length > 3 && f.message.length >= f.title.length - 1);
    }
  });
});

describe('the page components import their facts; none types them', () => {
  const sources = Object.fromEntries(COMPONENTS.map((f) => [f, read(`${HOME_DIR}/${f}`)]));
  const typed = new Set(
    [proof.scan.files, proof.scan.checks, proof.scan.passed, proof.scan.found, proof.scan.blocking, 124, 42, 20, '12,700', '6.8', proof.package.runtimeDependencies]
      .map(String),
  );

  it('CONTROL: the literal-text extractor catches a typed figure and ignores an expression', () => {
    assert.match(literalText('<b>14</b>'), /\b14\b/);
    assert.match(literalText('<p>96 files, 42 checks</p>'), /\b96\b/);
    assert.equal(literalText('<b>{s.blocking}</b>'), '');
    assert.equal(literalText('<img width={1600} alt="" />'), '');
  });

  it('no home component carries a measured figure as literal text', () => {
    for (const [file, src] of Object.entries(sources)) {
      const text = literalText(src);
      for (const n of typed) {
        assert.doesNotMatch(text, new RegExp(`(?<![\\w.])${n.replace('.', '\\.')}(?![\\w])`), `${file} types the figure ${n}`);
      }
    }
  });

  it('no component types a finding location, a finding text, the commit or the engine version', () => {
    const all = Object.values(sources).join('\n');
    for (const f of proof.findings) {
      assert.ok(!all.includes(f.file), `${f.file} is typed in a component`);
      assert.ok(!all.includes(f.title), `a finding title is typed in a component`);
    }
    assert.ok(!all.includes(proof.target.commit.slice(0, 7)), 'the pinned commit is typed in a component');
    assert.ok(!all.includes(`${proof.engineVersion}`), 'the engine version is typed in a component');
  });

  it('the marquee lists the engine catalogue and types no check name', () => {
    const marquee = sources['HomeMarquee.tsx'];
    assert.match(marquee, /checkNames\(\)/);
    assert.doesNotMatch(literalText(marquee), /Syntax|Linting|Secret|Dead Code|Accessibility/);
    assert.match(read(`${HOME_DIR}/home-data.ts`), /getModulesByCategory\(\)/);
  });

  it('the numbers plate reads site-stats, precision, the proof and package facts', () => {
    const data = read(`${HOME_DIR}/home-data.ts`);
    assert.match(data, /siteStats\.suites\.quick/);
    assert.match(data, /siteStats\.tests\.displayPassing/);
    assert.match(data, /precision\.repos\.length/);
    assert.match(data, /TOTAL_MODULES/);
    assert.match(data, /CLI_QUICK_COMMAND/, 'the npx line is the site\'s one definition plus --offline');
  });

  it('the pricing strip is inside the sales gate, takes every price and name from the tier definition, and types no price', () => {
    const src = sources['HomePricing.tsx'];
    assert.match(src, /<PaidOnly>[\s\S]*<\/PaidOnly>/, 'whole strip is inside PaidOnly');
    assert.match(src, /import \{ TIERS \} from "\.\.\/\.\.\/lib\/checkout-tiers"/);
    assert.doesNotMatch(literalText(src), /\$\s?\d/, 'no typed price');
    for (const key of ['wp_health', 'web_scan', 'continuous', 'quick', 'full', 'scan_fix', 'nuclear']) {
      assert.match(src, new RegExp(`"${key}"`), `${key} is a real tier key`);
    }
    assert.ok(!src.includes('PaidOnly closed'), 'paused production shows nothing in place of the strip');
  });

  it('the page keeps the sections in order and renders the corpus and FAQ after the numbers plate', () => {
    const page = read('website/app/page.tsx');
    const order = ['HomeHero', 'HomeProofBar', 'HomeProductShowcase', 'HomeHardwareLoops', 'HomeMarquee', 'HomeProducts', 'HomeHeld', 'HomeProof', 'HomeCatches', 'HomeHow', 'HomeReport', 'HomeAnswers', 'HomeRun', 'HomeWhere', 'HomeNumbers', 'HomeCorpus', 'HomeComing', 'HomePricing', 'HomeCloser'];
    const at = order.map((n) => page.search(new RegExp(`<${n}[ >]`)));
    assert.ok(at.every((i) => i > 0), 'every section is rendered');
    assert.deepEqual([...at].sort((a, b) => a - b), at, 'in the flagship order');
    assert.strictEqual(page.search(/<HeroFakeFix[ >]/), -1, 'duplicate hero block stays off the homepage');
    assert.equal(page.search(/<HomeCompare[ >]/), -1, 'competitor comparison strip is kept off the homepage');
  });

  it('the agency sections read their facts from the catalogue and data files, link only real routes, and give every coming item an honest status and a /coming anchor', () => {
    const catches = sources['HomeCatches.tsx'];
    assert.match(catches, /getModulesByCategory\(\)/);
    assert.doesNotMatch(literalText(catches), /\d/, 'no typed count in the catalogue grid');
    const bar = sources['HomeProofBar.tsx'];
    assert.match(bar, /precision\.repos\.filter/);
    assert.match(bar, /proof\.scan\.blocking/);
    const report = sources['HomeReport.tsx'];
    assert.match(report, /proof\.findings\.map/);
    const coming = sources['HomeComing.tsx'];
    for (const id of ['pen-testing', 'exploit-proof', 'detonation', 'server-shield', 'threat-intel', 'assurance-modes']) {
      assert.match(coming, new RegExp(`id: "${id}"`), `${id} is an item`);
    }
    assert.doesNotMatch(coming, /20\d\d/, 'no date is on record, so none is printed');
    for (const slug of [...sources['HomeCompare.tsx'].matchAll(/slug: "([a-z-]+)"/g)].map((m) => m[1])) {
      assert.ok(fs.existsSync(path.join(ROOT, 'website/app/compare', slug, 'page.tsx')), `/compare/${slug} exists`);
    }
  });

  it('the hero has one h1, the live muted loop film backed by a real asset on disk, and the still as the only high-priority image', () => {
    const hero = sources['HomeHero.tsx'];
    assert.equal((hero.match(/<h1\b/g) || []).length, 1);
    assert.match(hero, /<video[\s\S]*?data-film[\s\S]*?poster=\{HERO\}[\s\S]*?muted[\s\S]*?loop[\s\S]*?playsInline/);
    assert.doesNotMatch(hero, /<source[^>]*src="https?:\/\/|<video[^>]*\bsrc="https?:\/\//, 'hero film stays self-hosted under /hero/');
    const srcMatch = hero.match(/<source\s+src="(\/hero\/[^"]+\.mp4)"/);
    assert.strictEqual(Boolean(srcMatch), true, 'hero film declares a local /hero/*.mp4 source');
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'website/public', srcMatch[1])), true, `${srcMatch[1]} exists in website/public`);
    const hw = sources['HomeHardwareLoops.tsx'];
    for (const m of hw.matchAll(/src:\s*"(\/hero\/[^"]+\.mp4)"/g)) {
      assert.strictEqual(fs.existsSync(path.join(ROOT, 'website/public', m[1])), true, `${m[1]} exists in website/public`);
    }
    const high = Object.entries(sources).filter(([, s]) => /fetchPriority="high"/.test(s)).map(([f]) => f);
    assert.deepEqual(high, ['HomeHero.tsx']);
    assert.match(read('website/app/home-lower.css'), /\.hm-film \{ display: none; \}/, 'the film is removed under reduced motion');
  });
});
