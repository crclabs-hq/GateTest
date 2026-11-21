'use strict';

// Review findings on the playground polish: the share token never exceeds its
// budget (even for incompressible input), cut messages are said to be cut, the
// phone input shows OUR validation message, and the score page's free-scan link
// is built for the page's own host.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { installTsRequire } = require('./helpers/route-harness');
const { signShare, verifyShare, SHARE_TOKEN_BUDGET } = require('../website/app/lib/share-token');
const { trimForShare, findingTotal } = require('../website/app/lib/share-view');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const WEB = path.join(ROOT, 'website');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const key = crypto.randomBytes(32);
const scannedAt = '2026-11-22T08:00:00.000Z';
const now = Date.parse(scannedAt) + 60_000;
const rnd = (n) => crypto.randomBytes(Math.ceil(n * 0.75)).toString('base64').replace(/[+/=]/g, 'x').slice(0, n);

/** Incompressible: every string is random, every list long. */
function randomResult({ nModules = 80, nFindings = 8, total = 500, len = 400 } = {}) {
  return {
    status: 'complete', repo_url: `https://github.com/${rnd(40)}/${rnd(60)}`, tier: 'free', grade: 'C', gradeColor: '#d97706', healthScore: 71,
    totalIssues: total, countLabel: rnd(len), counts: { blocking: 2, held: 5, warning: total - 7, info: 0 }, duration: 9000,
    resultHeader: rnd(len), scopeLabel: rnd(len), gradeSummary: rnd(len), upgradeNote: rnd(len), scannedAt, engine: 'cli', engineNote: rnd(len),
    modules: Array.from({ length: nModules }, () => ({ name: rnd(len), status: 'failed', checks: 9, issues: 4, duration: 12.5, bands: { blocking: 1, held: 1, warning: 2, info: 0 }, skipped: rnd(len) })),
    topFindings: Array.from({ length: nFindings }, () => ({ module: rnd(len), rule: rnd(len), band: 'warning', severity: 'warning', file: rnd(len), line: 3, message: rnd(len * 2) })),
    coverage: { filesAnalysed: 4, filesInRepo: 9, source: rnd(len), wallMs: 100 }, viewer: { signedIn: true, canFix: true },
  };
}

describe('share token budget holds for any input', () => {
  it('random incompressible results of several shapes always fit, verify, and keep the grade, the score and the counts', () => {
    for (const shape of [{}, { nModules: 300, len: 900 }, { nModules: 3, nFindings: 8, len: 1500 }, { nModules: 0, nFindings: 0 }]) {
      const r = randomResult(shape);
      const t = signShare(r, key);
      assert.ok(t.length <= SHARE_TOKEN_BUDGET, `token ${t.length} > ${SHARE_TOKEN_BUDGET} for ${JSON.stringify(shape)}`);
      assert.ok(`https://gatetest.io/playground?s=${t}&ref=share`.length < 2000);
      const v = verifyShare(t, { key, now });
      assert.ok(v.result, JSON.stringify(v));
      assert.equal(v.result.grade, 'C');
      assert.equal(v.result.healthScore, 71);
      assert.deepEqual(v.result.counts, r.counts);
      assert.ok(Array.isArray(v.result.modules) && Array.isArray(v.result.topFindings), 'the page needs both lists');
      if (v.result.topFindings.length < Math.min(r.topFindings.length, 8) || v.result.modules.length < r.modules.length) assert.ok(v.result.shareTrim, 'every cut is recorded');
    }
  });
  it('the worst input falls to the headline-only form: zero findings, counts and total kept, and it says so', () => {
    const r = randomResult({ nModules: 300, len: 1500 });
    const v = verifyShare(signShare(r, key), { key, now });
    assert.equal(v.result.topFindings.length, 0);
    assert.equal(v.result.shareTrim.essentialsOnly, true);
    assert.equal(v.result.shareTrim.findingsShown, 0);
    assert.equal(v.result.shareTrim.findingsTotal, findingTotal(r));
  });
  it('CONTROL: a small result is untouched by the new rungs (no shareTrim, all findings)', () => {
    const r = randomResult({ nModules: 2, nFindings: 2, total: 2, len: 20 });
    r.modules.forEach((m) => { m.status = 'passed'; m.issues = 0; delete m.bands; });
    const v = verifyShare(signShare(r, key), { key, now });
    assert.equal(v.result.topFindings.length, 2);
    assert.equal(v.result.shareTrim, undefined);
  });
});

describe('a message cut to the character limit is recorded and said', () => {
  const r = { topFindings: [{ message: 'x'.repeat(500) }, { message: 'short' }], totalIssues: 2 };
  it('trimForShare counts the shortened messages', () => {
    assert.equal(trimForShare(r).shareTrim.messagesShortened, 1);
  });
  it('CONTROL: nothing cut, nothing recorded', () => {
    assert.equal(trimForShare({ topFindings: [{ message: 'short' }], totalIssues: 1 }).shareTrim, undefined);
  });
  it('the trim note says "long messages are shortened"', () => {
    const saved = {};
    installTsRequire();
    for (const ext of ['.ts', '.tsx']) {
      saved[ext] = Module._extensions[ext];
      Module._extensions[ext] = (mod, filename) => {
        const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX }, fileName: filename });
        mod._compile(outputText, filename);
      };
    }
    try {
      const React = require(path.join(WEB, 'node_modules', 'react'));
      const { renderToStaticMarkup } = require(path.join(WEB, 'node_modules', 'react-dom', 'server'));
      const { SharedTrimNote } = require(path.join(WEB, 'app', 'playground', '_components', 'ResultNotes.tsx'));
      const out = renderToStaticMarkup(React.createElement(SharedTrimNote, { trim: { messagesShortened: 1 } }));
      assert.match(out, /long messages are shortened/);
      assert.equal(renderToStaticMarkup(React.createElement(SharedTrimNote, { trim: {} })), '');
    } finally {
      for (const ext of ['.ts', '.tsx']) { if (saved[ext]) Module._extensions[ext] = saved[ext]; else delete Module._extensions[ext]; }
    }
  });
});

describe('the repository field and the score-page link', () => {
  it('the repo input is text with a url keyboard, so our own validation message shows', () => {
    const page = read('website/app/playground/page.tsx');
    const input = page.slice(page.indexOf('id="playground-repo-url"'), page.indexOf('/>', page.indexOf('id="playground-repo-url"')));
    assert.match(input, /type="text"/);
    assert.match(input, /inputMode="url"/);
    assert.match(input, /autoCapitalize="none"/);
    assert.match(input, /spellCheck=\{false\}/);
    assert.doesNotMatch(input, /type="url"/);
  });
  it('the score page builds the free-scan URL for the page\'s own host, and offers none where the free scan cannot read the host', () => {
    const s = read('website/app/score/[owner]/[repo]/page.tsx');
    assert.match(s, /const pageHost = canonicalScanHost\(host \|\| "github\.com"\);/);
    assert.match(s, /const freeScanUrl = pageHost === "github\.com" \? repoUrlFor\(pageHost, `\$\{owner\}\/\$\{repo\}`\) : null;/);
    assert.match(s, /\{freeScanUrl \? \(/);
    assert.doesNotMatch(s, /https:\/\/github\.com\/\$\{owner\}/);
    // CONTROL: the helper really maps the two hosts, so the branch above is the one that matters.
    const { canonicalScanHost, repoUrlFor } = require('../website/app/lib/scan-history-store');
    assert.equal(repoUrlFor(canonicalScanHost('github.com'), 'a/b'), 'https://github.com/a/b');
    assert.equal(canonicalScanHost('merjax.com'), 'gluecron.com');
  });
});

describe('review round 2: shorthand, module names, command wrapping', () => {
  it('the repo field takes owner/repo through the home hero\'s one rule', () => {
    const page = read('website/app/playground/page.tsx');
    assert.match(page, /import \{ heroTarget \} from "@\/app\/lib\/hero-target";/);
    assert.match(page, /const target = heroTarget\(repoUrl\);/);
    const { heroTarget } = require('../website/app/lib/hero-target');
    assert.equal(heroTarget('acme/app').target, 'https://github.com/acme/app');
    assert.equal(heroTarget('github.com/acme/app').target, 'https://github.com/acme/app');
    assert.equal(heroTarget('https://github.com/acme/app.git').target, 'https://github.com/acme/app');
    // CONTROL: a non-repository still gets our validation sentence, not a scan.
    assert.equal(heroTarget('hello').kind, 'invalid');
    assert.equal(heroTarget('https://example.com').kind, 'site');
  });
  it('result module names use the site\'s one display label, not the raw id', () => {
    const page = read('website/app/playground/page.tsx');
    assert.match(page, /const resultModuleName = \(name: string\): string => MODULE_LABELS\[name\] \|\| moduleLabel\(name\);/);
    assert.match(page, /\{resultModuleName\(mod\.name\)\}/);
    const { moduleLabel } = require('../website/app/lib/module-label');
    assert.equal(moduleLabel('codeQuality'), 'Code Quality');
    assert.equal(moduleLabel('claudeCompliance'), 'AI Output Compliance');
  });
  it('a command never breaks (not mid-word, not at a hyphen): the box scrolls instead', () => {
    const src = read('website/app/components/site/CommandBlock.tsx');
    assert.doesNotMatch(src, /break-all|break-words|whitespace-pre-wrap|overflow-wrap/);
    assert.match(src, /overflow-x-auto whitespace-pre font/);
  });
});
