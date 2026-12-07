'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { analyzeSlopDesignSignals, SLOP_DESIGN_RULES } = require('../src/core/slop-design-signals');

const CONTROL_PAIRS = [
  {
    rule: 'slop:badge-above-h1',
    hostile: [
      '<section className="hero">',
      '  <span className="inline-flex items-center rounded-full px-3 py-1 text-xs uppercase bg-neutral-100">New v2</span>',
      '  <h1 className="text-5xl font-bold">Build faster</h1>',
      '</section>',
    ].join('\n'),
    expectedLine: 2,
    quiet: [
      '<header><nav><a className="rounded-full px-4 py-2 text-xs">Sign in</a></nav></header>',
      '<section><p className="text-sm text-stone-500">Engineering</p><h1>Nothing ships unchecked.</h1></section>',
    ].join('\n'),
  },
  {
    rule: 'slop:icon-on-top-card-grid',
    hostile: [
      '<div className="grid md:grid-cols-3 gap-6">',
      '  <article><div className="w-10 h-10 rounded-xl bg-neutral-100"><svg /></div><h3>Fast</h3></article>',
      '  <article><div className="w-10 h-10 rounded-xl bg-neutral-100"><svg /></div><h3>Safe</h3></article>',
      '  <article><div className="w-10 h-10 rounded-xl bg-neutral-100"><svg /></div><h3>Clear</h3></article>',
      '</div>',
    ].join('\n'),
    expectedLine: 1,
    quiet: [
      '<div className="grid md:grid-cols-3 gap-8">',
      '  <article><h3>Fast</h3><p>Sub-second static analysis.</p></article>',
      '  <article><h3>Safe</h3><p>Zero egress by default.</p></article>',
      '  <article><h3>Clear</h3><p>Three-state verdicts.</p></article>',
      '</div>',
    ].join('\n'),
  },
  {
    rule: 'slop:coloured-card-accent-border',
    hostile: [
      '<article className="rounded-lg border-l-4 border-l-purple-500 bg-white p-6">Card A</article>',
      '<div className="rounded-lg border-t-4 border-t-indigo-500 bg-white p-6">Card B</div>',
    ].join('\n'),
    expectedLine: 1,
    quiet: [
      '<article className="rounded-lg border border-stone-200 border-l-4 border-l-stone-300 bg-white p-6">Matte</article>',
      '<div role="alert" className="border-l-4 border-l-amber-500 p-4">Status notice</div>',
    ].join('\n'),
  },
  {
    rule: 'slop:all-caps-label',
    hostile: [
      '<span className="text-xs font-semibold uppercase tracking-widest text-stone-500">Features</span>',
      '<p className="uppercase tracking-[0.2em] text-xs text-stone-600">Overview</p>',
    ].join('\n'),
    expectedLine: 1,
    quiet: [
      '<span className="text-xs font-medium text-stone-500">Features</span>',
      '<span className="uppercase text-xs tracking-normal text-stone-600">USD</span>',
    ].join('\n'),
  },
  {
    rule: 'slop:lone-serif-italic-hero',
    hostile: [
      '<section>',
      '  <h1 className="text-5xl font-sans font-bold">',
      '    Ship software <span className="font-serif italic font-normal">effortlessly</span> today.',
      '  </h1>',
      '</section>',
    ].join('\n'),
    expectedLine: 3,
    quiet: [
      '<h1 className="font-serif text-5xl">Nothing ships unchecked.</h1>',
      '<h1 className="text-5xl font-bold">Ship <span className="text-stone-500">today.</span></h1>',
    ].join('\n'),
  },
  {
    rule: 'slop:purple-glow',
    hostile: [
      '<div className="relative">',
      '  <div className="bg-violet-500/20 blur-3xl w-96 h-96" />',
      '  <button className="bg-gradient-to-r from-purple-500 to-blue-500 shadow-purple-500/30">Launch</button>',
      '</div>',
    ].join('\n'),
    expectedLine: 2,
    quiet: [
      '<div className="bg-stone-950 text-stone-100 shadow-sm">',
      '  <a className="text-indigo-700 underline">Documentation</a>',
      '</div>',
    ].join('\n'),
  },
  {
    rule: 'slop:glassmorphism',
    hostile: [
      '<div className="backdrop-blur-md bg-white/10 border border-white/20 rounded-xl p-6">Glass card</div>',
      '<div className="backdrop-blur-lg bg-slate-900/50 border border-slate-700/40 rounded-xl p-6">Dark glass</div>',
    ].join('\n'),
    expectedLine: 1,
    quiet: [
      '<header className="backdrop-blur-md bg-white/90 border-b border-stone-200">Navigation</header>',
      '<div className="bg-white border border-stone-200 rounded-lg p-6">Matte card</div>',
    ].join('\n'),
  },
];

function collectMarkupFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMarkupFiles(full));
    else if (/\.(?:tsx|jsx|html)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('[GT-F.134] analyzeSlopDesignSignals — 7 measured AI-slop control pairs', () => {
  it('returns explicit not_checked for empty or non-string inputs', () => {
    for (const bad of [null, undefined, 123, {}, '', '   \n\t  ']) {
      const res = analyzeSlopDesignSignals(bad);
      assert.equal(res.status, 'not_checked');
      assert.equal(res.checked, false);
      assert.equal(typeof res.reason, 'string');
      assert.ok(res.reason.length > 0);
      assert.deepEqual(res.findings, []);
    }
  });

  it('covers all 7 measured rules with positive firing and quiet editorial controls', () => {
    assert.equal(CONTROL_PAIRS.length, 7);
    assert.deepEqual(CONTROL_PAIRS.map((p) => p.rule), [...SLOP_DESIGN_RULES]);

    for (const pair of CONTROL_PAIRS) {
      const pos = analyzeSlopDesignSignals(pair.hostile);
      assert.equal(pos.status, 'checked', `${pair.rule} hostile should be checked`);
      assert.equal(pos.checked, true);
      const matched = pos.findings.filter((f) => f.rule === pair.rule);
      assert.ok(matched.length >= 1, `${pair.rule} must fire on hostile fixture`);
      assert.equal(matched[0].line, pair.expectedLine, `${pair.rule} line mismatch`);
      for (const f of pos.findings) {
        assert.equal(f.severity, 'warning');
        assert.equal(f.standing, 'advisory');
        assert.equal(typeof f.message, 'string');
      }

      const neg = analyzeSlopDesignSignals(pair.quiet);
      assert.equal(neg.status, 'checked', `${pair.rule} quiet control should be checked`);
      assert.equal(neg.findings.length, 0, `${pair.rule} quiet control must stay clean, got: ${JSON.stringify(neg.findings)}`);
    }
  });

  it('ignores commented-out slop and supports options.rules filtering', () => {
    const commented = [
      '{/* <div className="backdrop-blur-md bg-white/10 border border-white/20" /> */}',
      '<!-- <span class="uppercase tracking-widest">Ignored</span> -->',
      '// <div className="bg-violet-500/20 blur-3xl" />',
      '<main className="bg-white text-stone-900"><h1>Editorial page</h1></main>',
    ].join('\n');
    const clean = analyzeSlopDesignSignals(commented);
    assert.equal(clean.status, 'checked');
    assert.equal(clean.findings.length, 0);

    const mixed = '<div className="border-l-4 border-l-blue-500 uppercase tracking-widest">Card</div>';
    const filtered = analyzeSlopDesignSignals(mixed, { rules: ['slop:all-caps-label'] });
    assert.deepEqual(filtered.findings.map((f) => f.rule), ['slop:all-caps-label']);
  });

  it('handles quoted delimiters and commented expressions via canonical source-strip', () => {
    const pos = analyzeSlopDesignSignals('<span title="a > b" className={cn("a } b", "uppercase tracking-widest")}>Tag</span>');
    assert.deepEqual(pos.findings.map((f) => f.rule), ['slop:all-caps-label']);

    const neg = analyzeSlopDesignSignals([
      'const doc = `\n  <div className="bg-violet-500/20 blur-3xl" />\n`;',
      '<div className={/* "backdrop-blur-md bg-white/10 border border-white/20" */ "bg-white"}>Clean</div>',
    ].join('\n'));
    assert.equal(neg.status, 'checked');
    assert.deepEqual(neg.findings, []);
  });

  it('runs real-site smoke check across website/app/page.tsx and website/app/components/', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const pageFile = path.join(repoRoot, 'website', 'app', 'page.tsx');
    const compDir = path.join(repoRoot, 'website', 'app', 'components');
    const files = [pageFile, ...collectMarkupFiles(compDir)].sort();
    assert.ok(files.length >= 50, `expected >= 50 site markup files, found ${files.length}`);

    const totals = Object.fromEntries(SLOP_DESIGN_RULES.map((r) => [r, 0]));
    for (const file of files) {
      const res = analyzeSlopDesignSignals(fs.readFileSync(file, 'utf8'));
      assert.equal(res.status, 'checked', `${file} should be checked`);
      assert.equal(res.checked, true);
      for (const f of res.findings) {
        assert.equal(f.severity, 'warning');
        assert.equal(f.standing, 'advisory');
        totals[f.rule] += 1;
      }
    }

    const pageRes = analyzeSlopDesignSignals(fs.readFileSync(pageFile, 'utf8'));
    assert.equal(pageRes.findings.length, 0, 'website/app/page.tsx should remain clean');
    assert.deepEqual(Object.keys(totals), [...SLOP_DESIGN_RULES]);
  });

  it('wires analyzeSlopDesignSignals into NoSlopModule as advisory warnings with 0 blocking errors on website/app/', async () => {
    const NoSlopModule = require('../src/modules/no-slop');
    const { makeTempDir } = require('./helpers/tmp-dir');
    const tmp = makeTempDir('gt-f134-mod-');
    try {
      const write = (rel, text) => {
        const full = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
      };
      write('src/Slop.tsx', `export const Slop = () => (\n${CONTROL_PAIRS[0].hostile}\n);\n`);
      write('src/Suppressed.tsx', 'export const S = () => (\n  // no-slop-ok\n  <span className="text-xs font-semibold uppercase tracking-widest">Features</span>\n);\n');
      write('src/Clean.tsx', `export const Clean = () => (\n${CONTROL_PAIRS[0].quiet}\n);\n`);
      const checks = [];
      await new NoSlopModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: tmp });
      const slopHits = checks.filter((c) => c.file === 'src/Slop.tsx' && c.signal === 'slop:badge-above-h1');
      assert.equal(slopHits.length, 1);
      assert.equal(slopHits[0].severity, 'warning');
      assert.equal(slopHits[0].standing, 'advisory');
      assert.equal(checks.filter((c) => c.file === 'src/Suppressed.tsx').length, 0);
      assert.equal(checks.filter((c) => c.file === 'src/Clean.tsx').length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    const siteChecks = [];
    const repoRoot = path.resolve(__dirname, '..');
    await new NoSlopModule().run(
      { addCheck(name, passed, d = {}) { siteChecks.push({ name, passed, ...d }); } },
      { projectRoot: path.join(repoRoot, 'website', 'app') },
    );
    const designErrors = siteChecks.filter((c) => !c.passed && c.signal && c.severity === 'error');
    assert.deepEqual(designErrors, [], 'slop design signals must never emit blocking errors on website/app/');
  });
});
