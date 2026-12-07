// Coverage and skip reasons (audit 2026-11-30, A4 and A5): a partial read always says why, and every
// module skip carries a machine-readable reason. Control pairs: the real shape that must say it, and the
// shape beside it that must stay quiet.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { coverageReasonOf, coverageFieldsOf } = require('../src/core/coverage-reason');
const { cutAtWord, skipFieldsOf, skipLabelOf } = require('../website/app/lib/skip-reason');
const { customerReason, customerCoverageReason, customerCoverageCause, PHRASES } = require('../website/app/lib/not-checked-copy');
const { translateSummary } = require('../website/app/lib/cli-engine-runner');
const { treeCoverageOf, notCheckedSentence, neutralReason } = require('../website/app/lib/gate-verdict');
const { notCheckedLines, buildDescription } = require('../website/app/lib/github-callback');
const { buildGluecronPayload: buildMerjaxPayload } = require('../website/app/lib/gluecron-callback'); // retired-ok: compatibility filename and export
const { customerModules } = require('../website/app/lib/customer-scan-payload');
const { customerNotCheckedList, customerModuleChecks } = require('../website/app/lib/not-checked-copy');
const { deriveModuleCoverage, deriveFreeCheckNames } = require('../website/app/lib/health-score');
const { notCheckedVerdict, knownKind, skipReasonOf } = require('../src/core/not-checked');
const BaseModule = require('../src/modules/base-module');
const { makeTempDir } = require('./helpers/tmp-dir');
const { validateScanResult } = require('../website/app/lib/scan-result-schema');
const { BUDGET_SKIP_REASON } = require('../src/core/gate-status');
const { TestResult, GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const EnvIntegrityModule = require('../src/modules/env-integrity');

const SCAN = { filesAnalysed: 4000, filesInRepo: 6269, cap: 4000 };

describe('coverageReasonOf: the cause that cut the read, never a guess from the file count', () => {
  const cut = (loaded, scan) => coverageReasonOf({ truncated: true, ...loaded }, { ...SCAN, ...scan });
  it('per-scan file cap names the numbers (the 2156-scan case: reason was empty)', () => {
    assert.deepEqual(cut({ truncatedBy: 'file-cap' }), { kind: 'file-cap', reason: '4000 of 6269 files read (per-scan file cap of 4000)' });
    assert.equal(cut({ truncatedBy: 'file-cap' }, { filesAnalysed: 3990 }).kind, 'file-cap', 'the reader said so');
    assert.equal(cut({ truncatedBy: null }).kind, 'file-cap', 'the executor cut a wider read down to the cap itself');
  });
  it('a byte cap, a cut archive and a one-by-one read are not the file cap, whatever the tree size', () => {
    assert.equal(cut({ truncatedBy: 'bytes' }, { filesAnalysed: 3100 }).kind, 'byte-cap');
    assert.equal(cut({ truncatedBy: 'stream-end' }, { filesAnalysed: 3100 }).kind, 'archive-cut');
    assert.equal(cut({ endMissing: true }, { filesAnalysed: 3100 }).kind, 'archive-cut');
    assert.equal(cut({ truncatedBy: 'per-file-reads' }, { filesAnalysed: 200 }).kind, 'per-file-read-cap');
    assert.equal(cut({ truncatedBy: 'host-tree' }, { filesAnalysed: 200 }).kind, 'host-tree');
    assert.equal(cut({ truncatedBy: 'archive-files' }, { filesAnalysed: 3100 }).kind, 'archive-file-cap');
  });
  it('archive fallback keeps the host error and wins over the cap', () => {
    assert.deepEqual(cut({ archiveFallback: { reason: 'archive answered HTTP 503' }, truncatedBy: 'per-file-reads' }, { filesAnalysed: 200 }), { kind: 'archive-fallback', reason: 'archive answered HTTP 503' });
  });
  it('workspace cap and result trim are named', () => {
    assert.equal(coverageReasonOf({ truncated: false }, { workspaceTruncated: true, workspaceDroppedCount: 12 }).kind, 'workspace-cap');
    assert.equal(coverageReasonOf({ truncated: false, archiveFallback: { reason: 'HTTP 503' } }, { workspaceTruncated: true }).kind, 'workspace-cap', 'a fallback that still read every file is not the cause');
    assert.equal(coverageReasonOf({ truncated: false }, { resultTruncated: { reason: 'x' } }).kind, 'result-trim');
  });
  it('a truncated read with no known cause still says something (never empty)', () => {
    assert.equal(cut({}, { filesAnalysed: 10, filesInRepo: 10 }).kind, 'read-incomplete');
  });
  it('every authored sentence is on the customer allowlist; one that is not authored is not', () => {
    for (const by of ['file-cap', 'bytes', 'stream-end', 'per-file-reads', 'host-tree', 'archive-files', 'zz']) {
      const { reason } = cut({ truncatedBy: by }, { filesAnalysed: 10 });
      assert.equal(customerCoverageReason(reason), reason);
    }
    for (const scan of [{ workspaceTruncated: true, workspaceDroppedCount: 3 }, { resultTruncated: {} }]) {
      const { reason } = coverageReasonOf({ truncated: false }, scan);
      assert.equal(customerCoverageReason(reason), reason);
    }
    assert.doesNotMatch(customerCoverageReason('1 of 2 files read (set ANTHROPIC_API_KEY in /opt/gatetest)'), /ANTHROPIC|opt/);
  });
  it('control: a complete read has no reason, no kind and no flag', () => {
    assert.equal(coverageReasonOf({ truncated: false }, SCAN), null);
    assert.deepEqual(coverageFieldsOf({ truncated: false }, SCAN), { coverageTruncated: false, coverageReason: null, coverageReasonKind: null });
  });
});

describe('coverage reason reaches the report', () => {
  const result = { status: 'complete', modules: [{ name: 'a', status: 'passed', checks: 1 }], totalIssues: 0, filesAnalysed: 4000, filesInRepo: 6269, ...coverageFieldsOf({ truncated: true, truncatedBy: 'file-cap' }, SCAN) };
  it('treeCoverageOf, the PR comment and the commit status say the cap, not "the archive was not used"', () => {
    assert.match(treeCoverageOf(result).sentence, /per-scan file cap of 4000/);
    assert.doesNotMatch(treeCoverageOf(result).sentence, /archive was not used/);
    const lines = notCheckedLines({ ...result, modules: [] }, []).join('\n');
    assert.match(lines, /Coverage:\*\* 4000 of 6269 files analysed/);
    assert.match(lines, /per-scan file cap of 4000/);
    assert.match(buildDescription(result), /4000 of 6269 files read \(per-scan file cap of 4000\), rest not checked, 0 issues found/);
  });
  it('the status keeps the issue count and whole words when the cause is too long', () => {
    const long = { ...result, totalIssues: 17, ...coverageFieldsOf({ truncated: true, truncatedBy: 'per-file-reads' }, { ...SCAN, filesAnalysed: 200 }), changedAllRead: true, unreadFiles: { binary: 0, oversize: 2, unspecified: 0 } };
    const d = buildDescription(long);
    assert.ok(d.length <= 140, d);
    assert.match(d, /17 issues found/);
  });
  it('control: a stored row from before the kind existed is still the archive fallback', () => {
    const cause = customerCoverageCause({ coverageReason: 'archive answered HTTP 503' });
    assert.match(cause.cause, /whole-repository archive was not used/);
    assert.match(cause.text, /HTTP 503/);
  });
  it('control: an untruncated result says nothing about coverage', () => {
    assert.equal(treeCoverageOf({ coverageTruncated: false }), null);
  });
});

describe('skipReasonOf: the cause is the kind the module set, never its words', () => {
  const WORDY = 'NOT CHECKED: no readable package-lock.json or package.json in the repository: needs a browser, a licence key and a time budget';
  const cases = [
    [{ status: 'skipped', error: 'not applicable: No route files found', skipKind: 'not_applicable', reasonKind: 'no-target' }, 'no-target'],
    [{ status: 'skipped', error: 'not applicable: No route files found', skipKind: 'not_applicable' }, 'not-applicable'],
    [{ status: 'skipped', error: 'NOT CHECKED: produced no checks' }, 'no-checks'],
    [{ status: 'skipped', skipped: BUDGET_SKIP_REASON }, 'budget'],
    [{ status: 'skipped', error: 'No-Slop Gate needs a GateTest key (gatetest.io/pricing)', skipKind: 'not_checked', reasonKind: 'licensed' }, 'licensed'],
    [{ status: 'skipped', error: WORDY, skipKind: 'not_checked' }, 'unavailable'],
    [{ status: 'skipped', error: WORDY, skipKind: 'not_checked', reasonKind: 'lockfile-missing' }, 'lockfile-missing'],
    [{ status: 'skipped', error: WORDY, skipKind: 'not_checked', reasonKind: 'acme-customer.yml' }, 'unavailable'],
    [{ status: 'skipped', error: WORDY, skipKind: 'not_checked', reasonKind: 'constructor' }, 'unavailable'],
    [{ status: 'skipped', error: 'Module "x" skipped in incremental mode (full graph)' }, 'unavailable'],
    [{ status: 'skipped', error: 'NOT CHECKED: Security scan stopped at its time budget (90s', skipKind: 'not_checked' }, 'unavailable'],
    [{ status: 'skipped', error: '' }, 'unspecified'],
  ];
  for (const [input, want] of cases) {
    it(`${JSON.stringify(input).slice(0, 130)} -> ${want}`, () => {
      const skip = skipReasonOf(input);
      assert.equal(skip.code, want);
      assert.ok(skip.text.length > 0);
      assert.ok(Object.hasOwn(PHRASES, want), 'every code has a customer sentence');
    });
  }
  it('the sentence is the kind\'s, whatever the words; no kind, or one off the list, is neutral', () => {
    for (const [kind, text] of Object.entries(PHRASES)) assert.equal(customerReason(WORDY, 'x', undefined, kind), text);
    for (const kind of [undefined, 'not-checked:acme-customer', 'toString']) assert.equal(customerReason(WORDY, 'x', undefined, kind), 'not checked on this scan');
    assert.equal(customerReason(BUDGET_SKIP_REASON, 'x', undefined, 'budget'), customerReason(BUDGET_SKIP_REASON), 'one sentence for the budget cut');
  });
  it('the kind leaves the engine: TestResult.toJSON carries reasonKind, and only when set', () => {
    const r = new TestResult('noSlop');
    assert.equal('reasonKind' in r.toJSON(), false);
    r.reasonKind = 'licensed';
    assert.equal(r.toJSON().reasonKind, 'licensed');
  });
  it('a cut ends at a word; the stored words are capped', () => {
    assert.equal(cutAtWord('one two three', 9), 'one two');
    assert.equal(cutAtWord('one two three', 7), 'one two');
    const out = translateSummary({ results: [{ module: 'm', passedChecks: 0, errors: 0, checks: [], status: 'skipped', error: `NOT CHECKED: ${'w'.repeat(5000)}` }] });
    assert.ok(out.modules[0].skipped.length <= 300);
  });
  it('control: a module that ran has no skip reason', () => {
    assert.equal(skipReasonOf({ status: 'passed', error: null }), null);
    assert.deepEqual(skipFieldsOf({ status: 'passed' }, false, 'passed', String), {});
  });
});

describe('translateSummary stamps the reason on the envelope', () => {
  const mk = (module, extra) => ({ module, passedChecks: 0, errors: 0, warnings: 0, infoFindings: 0, checks: [], duration: 1, ...extra });
  const out = translateSummary({ results: [
    mk('rollbackHonesty', { status: 'skipped', error: 'not applicable: No deploy scripts found — nothing to validate', skipKind: 'not_applicable', reasonKind: 'no-target', passedChecks: 1 }),
    mk('envIntegrity', { status: 'skipped', error: 'NOT CHECKED: produced no checks' }),
    mk('syntax', { status: 'passed', passedChecks: 3 }),
    mk('boom', { status: 'failed', error: 'threw' }),
  ] });
  const by = Object.fromEntries(out.modules.map((m) => [m.name, m]));
  it('a zero-check skip gets status skipped, its words and its code', () => {
    assert.equal(by.envIntegrity.status, 'skipped');
    assert.equal(by.envIntegrity.skipReason, 'no-checks');
    assert.match(by.envIntegrity.skipped, /produced no checks/);
  });
  it('an engine skip with a marker check keeps its envelope status and gains the code', () => {
    assert.equal(by.rollbackHonesty.status, 'passed');
    assert.equal(by.rollbackHonesty.skipReason, 'no-target');
    assert.equal(by.rollbackHonesty.skipped, undefined);
  });
  it('control: a clean module and a crashed module carry no skip reason', () => {
    assert.equal(by.syntax.skipReason, undefined);
    assert.equal(by.boom.skipReason, undefined);
    assert.ok(by.boom.crashed);
  });
  it('the label and the PR comment name the module with its reason', () => {
    assert.equal(skipLabelOf(by.envIntegrity), '`envIntegrity` (ran, produced no checks)');
    assert.equal(skipLabelOf({ name: 'x', status: 'skipped' }), '`x`');
    assert.equal(skipLabelOf({ name: 'x', status: 'skipped', skipped: 'raw words about a repository', skipReason: 'offline' }), '`x` (not run in offline mode)');
    const text = notCheckedLines({ modules: out.modules }, out.modules).join('\n');
    assert.match(text, /`envIntegrity` \(ran, produced no checks\)/);
    assert.doesNotMatch(text, /not checked on this scan/);
  });
  it('the result schema accepts the new fields', () => {
    const v = validateScanResult({ status: 'complete', modules: out.modules.map(({ name, status, skipped, skipReason }) => ({ name, status, ...(skipped ? { skipped } : {}), ...(skipReason ? { skipReason } : {}) })), coverageTruncated: true, coverageReason: 'x', coverageReasonKind: 'file-cap' });
    assert.equal(v.ok, true, JSON.stringify(v.problems));
  });
});

describe('the kind travels from the producing module to every surface', () => {
  const root = path.join(__dirname, '..');
  const tmp = () => makeTempDir('gt-kind-');
  const runModule = async (name, files, config = {}) => {
    const dir = tmp();
    for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); }
    const Mod = require(path.join(root, 'src/modules', name));
    const mod = new (Mod.default || Mod)();
    const result = new TestResult(mod.name);
    await mod.run(result, { projectRoot: dir, ...config });
    const verdict = notCheckedVerdict(result.checks);
    if (verdict) { result.skip(verdict.reason); result.skipKind = verdict.kind; result.reasonKind = verdict.reasonKind; }
    return { result, modules: translateSummary({ results: [JSON.parse(JSON.stringify(result.toJSON()))] }).modules };
  };
  const said = (modules) => {
    const scan = { status: 'complete', modules, totalIssues: 0, findings: [] };
    const merjax = buildMerjaxPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: scan });
    return { status: buildDescription(scan), comment: notCheckedLines(scan, modules).join('\n'), sentence: notCheckedSentence(scan) || '', paid: JSON.stringify(customerModules(modules)), merjax: JSON.stringify(merjax.details.modules), summary: merjax.summary };
  };
  it('cveFeed with a manifest and no lockfile on a repository scan names the lockfile, never "needs a repository"', async () => {
    const before = process.env.GATETEST_OFFLINE;
    process.env.GATETEST_OFFLINE = '1';
    try {
      const { result, modules } = await runModule('cve-feed', { 'package.json': JSON.stringify({ name: 'acme-secret-app', dependencies: { lodash: '4.17.20' } }) });
      assert.ok(result.checks.some((c) => c.reasonKind === 'lockfile-missing' && c.notChecked === true), JSON.stringify(result.checks));
      assert.equal(modules[0].skipReason, 'lockfile-missing');
      for (const [k, v] of Object.entries(said(modules))) {
        assert.match(v, /no readable lockfile was found for a dependency manifest/, k);
        assert.doesNotMatch(v, /needs a repository|website scan|acme-secret-app/, k);
      }
    } finally { if (before === undefined) delete process.env.GATETEST_OFFLINE; else process.env.GATETEST_OFFLINE = before; }
  });
  it('dead-code, security and data-integrity on a repository scan set their own kind, never "needs a repository"', async () => {
    const partial = { coverage: { truncated: true, filesAnalysed: 1, filesInRepo: 9, treePaths: ['a.js'] } };
    const { result } = await runModule('dead-code', { 'a.js': 'module.exports = 1;\n', 'package.json': '{"main":"a.js"}' }, partial);
    const c = result.checks.find((x) => x.name === 'dead-code:partial-tree-not-checked');
    assert.equal(c.reasonKind, 'partial-tree');
    assert.equal(customerReason(c.message, 'deadCode', undefined, c.reasonKind), 'only part of the repository was read, so this could not be decided');
    for (const [name, files] of [['security', { 'README.md': 'x' }], ['data-integrity', { 'README.md': 'x' }], ['dead-code', { 'a.js': 'x;\n' }]]) {
      const run = await runModule(name, files, partial);
      for (const x of run.result.checks.filter((k) => k.notChecked || k.notApplicable)) {
        assert.notEqual(knownKind(x.reasonKind), null, `${name}: ${x.name}`);
        assert.notEqual(x.reasonKind, 'repository', x.name);
      }
    }
    const src = (f) => fs.readFileSync(path.join(root, 'src/modules', f), 'utf8');
    for (const f of ['security.js', 'data-integrity.js', 'dead-code.js', 'cve-feed.js', 'performance.js', 'cross-file-taint.js']) {
      for (const line of src(f).split('\n').filter((l) => /\bnot(?:Checked|Applicable): true/.test(l) && !/^\s*(?:\/\/|\*)/.test(l))) assert.match(line, /reasonKind/, `${f}: ${line.trim()}`);
    }
  });
  it('a module that reads files says "needs a repository" on a website scan, where it is true', async () => {
    const urlOnly = { get: (k) => (k === 'webUrl' ? 'https://example.test/' : undefined), getModuleConfig: () => ({}) };
    for (const name of ['links', 'seo']) {
      const mod = new (require(path.join(root, 'src/modules', name)))();
      const result = new TestResult(mod.name);
      await mod.run(result, urlOnly);
      const list = customerNotCheckedList(deriveModuleCoverage([result.toJSON()]).notChecked);
      assert.deepEqual(list.map((n) => n.reason), ['needs a repository, so it is not part of a website scan'], name);
    }
  });
  it('the runner files the kind for a licensed module, an incremental skip, a marked skip and an empty module', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}');
    const key = process.env.GATETEST_API_KEY;
    delete process.env.GATETEST_API_KEY;
    try {
      const run = async (modules, options = {}, config = {}) => {
        const cfg = new GateTestConfig(dir);
        cfg.config = { ...cfg.config, ...config };
        const runner = new GateTestRunner(cfg, options);
        for (const [n, m] of Object.entries(modules)) runner.register(n, m);
        await runner.run(Object.keys(modules));
        return Object.fromEntries(runner.results.map((r) => [r.module, r.toJSON().reasonKind]));
      };
      const marked = { async run(r) { r.addCheck('m:x', true, { severity: 'info', notApplicable: true, reasonKind: 'no-target', message: 'words' }); } };
      const partial = { async run(r) { r.addCheck('p:x', true, { severity: 'info', notChecked: true, partial: true, reasonKind: 'lockfile-format', message: 'words' }); } };
      const clean = { async run(r) { r.addCheck('c:x', true, { message: 'looked' }); } };
      assert.deepEqual(await run({ noSlop: clean, marked, partial, empty: { async run() { /* records nothing */ } }, clean }), { noSlop: 'licensed', marked: 'no-target', partial: 'lockfile-format', empty: 'no-checks', clean: undefined });
      assert.deepEqual(await run({ deadCode: clean, clean }, { incrementalFiles: new Set([path.join(dir, 'a.js')]) }, { incremental: { skipList: ['deadCode'], alwaysRunList: [] } }), { deadCode: 'incremental', clean: undefined });
    } finally { if (key !== undefined) process.env.GATETEST_API_KEY = key; }
  });
  it('an absence that could not be judged carries the kind of why', () => {
    const at = (coverage) => { const r = new TestResult('x'); new BaseModule('x', 'x')._absence(r, { coverage }, 'x:missing', {}, 'A lockfile', ['package-lock.json']); return r.checks[0].reasonKind; };
    assert.equal(at({ truncated: true, filesAnalysed: 1, filesInRepo: 2, treePaths: [] }), 'partial-tree');
    assert.equal(at({ truncated: false, filesAnalysed: 1, filesInRepo: 2, treePaths: ['package-lock.json'] }), 'file-not-read');
    assert.equal(at(undefined), undefined, 'control: a real absence is a finding with no kind');
  });
  it('the free check list of a website scan and a crashed module carry the kind', () => {
    const live = { module: 'links', status: 'skipped', checks: [{ name: 'links:not-checked', passed: false, severity: 'info', notChecked: true, reasonKind: 'plan-order', message: 'needs a repository and a browser' }] };
    assert.equal(customerModuleChecks(deriveFreeCheckNames([live], ['links']))[0].reason, 'a check it depends on had not run');
    const crash = deriveModuleCoverage([{ module: 'links', status: 'failed', error: 'spawn /opt/x ENOENT', checks: [] }]).notChecked;
    assert.equal(customerNotCheckedList(crash)[0].reason, 'could not complete on this scan');
  });
  it('every reasonKind and every _notChecked kind written in src/ is on the closed list', () => {
    const seen = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.(?:js|cjs|mjs)$/.test(e.name)) for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:reasonKind: |_notChecked\(\w+, \{ kind: )'([^']*)'/g)) seen.push([f, m[1]]); } };
    walk(path.join(root, 'src'));
    assert.ok(seen.length >= 30, String(seen.length));
    assert.deepEqual(seen.filter(([, k]) => knownKind(k) === null), []);
  });
  it('no kind sentence names a vendor, a path or a host, and the two copies of the list are one', () => {
    const copyOf = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    assert.equal(copyOf('lib/not-checked-kinds.json'), copyOf('website/app/lib/not-checked-kinds.json'));
    for (const t of Object.values(PHRASES)) assert.doesNotMatch(t, /anthropic|claude|openai|\/|https?:|[A-Z]{3,}_/i, t);
  });
  it('a base-module reason carries its kind as data; plain text carries none', () => {
    const at = (reason) => { const mod = new BaseModule('x', 'x'); const r = new TestResult('x'); mod._notChecked(r, reason); return r.checks[0]; };
    assert.equal(at({ kind: 'repository', reason: 'words' }).reasonKind, 'repository');
    assert.equal(at({ kind: 'repository', reason: 'words' }).message, 'words');
    assert.equal('reasonKind' in at('words about a repository'), false);
    assert.equal('reasonKind' in at({ kind: 'made-up', reason: 'words' }), false);
  });
});

describe('the result-size trim says what it is and nothing else', () => {
  const trim = coverageFieldsOf({ truncated: false }, { resultTruncated: { reason: 'x' }, filesAnalysed: 90, filesInRepo: 100 });
  const scan = { status: 'complete', modules: [{ name: 'a', status: 'passed', checks: 1, issues: 3 }], totalIssues: 3, filesAnalysed: 90, filesInRepo: 100, unreadFiles: { binary: 10, oversize: 0, unspecified: 0 }, ...trim, engineMeta: { resultTruncated: {} } };
  it('no count of files is given as the trim\'s doing, on any surface', () => {
    assert.deepEqual(trim, { coverageTruncated: true, coverageReason: 'the result was over the size limit, so some details are not shown', coverageReasonKind: 'result-trim' });
    const status = buildDescription(scan);
    assert.match(status, /result over the size limit, some details not shown, 3 issues found/);
    const lines = notCheckedLines(scan, scan.modules).join('\n');
    assert.match(lines, /\*\*Trimmed:\*\* every finding is counted/);
    assert.doesNotMatch(lines, /\*\*Coverage:/);
    assert.match(lines, /10 files not read \(binary or over the per-file limit\)/, 'the unread files keep their own line and their own cause');
    const { sentence } = treeCoverageOf(scan);
    for (const t of [status, sentence]) assert.doesNotMatch(t, /90|100|files read|rest not checked|not made/);
    const clean = buildMerjaxPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: { ...scan, totalIssues: 0 } });
    assert.doesNotMatch(clean.summary, /in the files read|files read/);
    assert.match(clean.summary, /details are not shown/);
  });
  it('beside another cause the trim is still said, once', () => {
    const lines = notCheckedLines({ ...scan, filesAnalysed: 60, ...coverageFieldsOf({ truncated: true, truncatedBy: 'file-cap' }, { filesAnalysed: 60, filesInRepo: 100, cap: 60 }) }, []).join('\n');
    assert.match(lines, /per-scan file cap of 60, so 30 files were not read\./, '10 of the 40 are binary and have their own line');
    assert.equal(lines.match(/\*\*Trimmed:/g).length, 1);
  });
  it('control: no trim, no line', () => {
    assert.doesNotMatch(notCheckedLines({ ...scan, engineMeta: {}, coverageTruncated: false, coverageReasonKind: null }, []).join('\n'), /Trimmed/);
  });
});

describe('the Merjax callback details carry no raw cause', () => {
  it('modules, error, notCheckedReason, rootCause, read cause and engine error are customer sentences; findings and counts are untouched', () => {
    const raw = 'spawn /opt/gatetest/node_modules/.bin/tool ENOENT ANTHROPIC_API_KEY';
    const findings = [{ id: 'f1', rule: 'x', message: 'your own text in src/a.js', blocking: false }];
    const result = { status: 'complete', totalIssues: 1, findings, notCheckedReason: raw, rootCause: { class: 'crash', why: `config error: security — ${raw}`, extraLeak: raw }, modules: [{ name: 'a', status: 'skipped', checks: 0, issues: 0, skipped: raw, skipReason: 'offline', notChecked: raw, reason: raw, diagnostic: raw, details: ['[warning] mine (src/a.js:1)'] }, { name: 'b', status: 'skipped', skipped: raw, crashed: raw, error: raw, reason: raw, skipReason: `not-checked:${raw}` }, { name: 'c', status: 'skipped', reason: { leak: raw } }, null], coverageTruncated: true, coverageReason: raw, coverageReasonKind: 'archive-fallback', engineMeta: { error: raw, gateStatus: 'PASSED' } };
    const { details } = buildMerjaxPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: result });
    assert.doesNotMatch(JSON.stringify(details), /opt\/gatetest|ENOENT|ANTHROPIC/);
    assert.equal(details.notCheckedReason, PHRASES.unavailable);
    assert.equal(details.rootCause.why, 'config error: security — the module could not complete on this scan');
    assert.equal('extraLeak' in details.rootCause, false);
    assert.equal(details.modules[0].skipped, 'not run in offline mode');
    assert.equal(details.modules[0].notChecked, 'not run in offline mode');
    assert.equal(details.modules[0].reason, 'not run in offline mode');
    assert.equal(details.modules[1].crashed, 'could not complete on this scan');
    assert.equal(details.modules[1].reason, PHRASES.unavailable);
    assert.equal(details.modules[1].skipReason, 'unavailable');
    assert.equal('reason' in details.modules[2], false);
    assert.deepEqual(details.modules[0].details, ['[warning] mine (src/a.js:1)']);
    assert.deepEqual(details.findings, findings);
    assert.equal(details.engineMeta.gateStatus, 'PASSED');
    assert.equal(result.modules[0].skipped, raw, 'the caller\'s result is not mutated');
    assert.equal(buildMerjaxPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: { error: raw } }).details.error, 'could not complete on this scan');
    const clean = buildMerjaxPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: { status: 'complete', modules: [], notCheckedReason: 'no package.json at repo root', rootCause: { class: 'new', why: '2 new security findings in files changed by this diff' } } }).details;
    assert.equal(clean.notCheckedReason, 'no package.json at repo root', 'control: allowlisted notCheckedReason survives');
    assert.equal(clean.rootCause.why, '2 new security findings in files changed by this diff', 'control: authored rootCause survives');
  });
});

describe('multi-partial NOT CHECKED markers preserve every distinct gap', () => {
  const mkPartial = (name, markers) => {
    const r = new TestResult(name);
    for (const [id, message, reasonKind] of markers) r.addCheck(`${name}:${id}`, true, { severity: 'info', notChecked: true, partial: true, message, ...(reasonKind ? { reasonKind } : {}) });
    const verdict = notCheckedVerdict(r.checks);
    if (verdict) { r.skip(verdict.reason); r.skipKind = verdict.kind; r.reasonKind = verdict.reasonKind; }
    return translateSummary({ results: [JSON.parse(JSON.stringify(r.toJSON()))] }).modules;
  };
  it('two distinct partial markers (stopped-at-budget + not-examined) keep BOTH customer sentences on every surface', () => {
    const modules = mkPartial('security', [['budget', 'Security scan stopped at its time budget (12s) in /opt/gatetest/x', 'stopped-at-budget'], ['unparsed', 'secret-customer-file.js could not be examined', 'not-examined']]);
    const scan = { status: 'complete', modules, totalIssues: 0, findings: [] };
    const want = `${PHRASES['stopped-at-budget']}; ${PHRASES['not-examined']}`;
    const merjax = buildMerjaxPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: scan });
    const paid = customerModules(modules);
    assert.equal(paid[0].notChecked, want);
    assert.equal(customerModules(paid)[0].notChecked, want, 'idempotent on second pass');
    assert.equal(merjax.details.modules[0].notChecked, want);
    assert.equal('notCheckedKinds' in merjax.details.modules[0], false);
    for (const text of [notCheckedSentence(scan), notCheckedLines(scan, modules).join('\n'), merjax.summary]) {
      assert.ok(text.includes(want), text);
      assert.doesNotMatch(text, /opt\/gatetest|secret-customer-file/i);
    }
  });
  it('cveFeed lockfile-format + lockfile-missing and a short pair on commit status keep BOTH sentences', () => {
    const cve = mkPartial('cveFeed', [['fmt', 'poetry.lock is not read yet', 'lockfile-format'], ['miss', 'no readable lockfile for acme/package.json', 'lockfile-missing']]);
    const wantCve = `${PHRASES['lockfile-format']}; ${PHRASES['lockfile-missing']}`;
    assert.equal(customerModules(cve)[0].notChecked, wantCve);
    assert.ok(notCheckedLines({ status: 'complete', modules: cve }, cve).join('\n').includes(wantCve));
    const short = mkPartial('cveFeed', [['off', 'offline run', 'offline'], ['gap', 'unexamined', 'not-examined']]);
    const status = buildDescription({ status: 'complete', modules: short, totalIssues: 0, findings: [] }, 'strict');
    assert.ok(status.length <= 140 && status.includes(`${PHRASES.offline}; ${PHRASES['not-examined']}`), status);
  });
  it('mixed partial markers (one with reasonKind, one without) keep both sentences; control: duplicate kind dedupes once', () => {
    const mixed = mkPartial('security', [['budget', 'Security scan stopped at time budget', 'stopped-at-budget'], ['work', 'src/a.js: reached work budget (20000 steps)', null]]);
    assert.equal(customerModules(mixed)[0].notChecked, `${PHRASES['stopped-at-budget']}; reached its work limit before finishing`);
    const same = mkPartial('cveFeed', [['a', 'dir1/package.json missing lockfile', 'lockfile-missing'], ['b', 'dir2/package.json missing lockfile', 'lockfile-missing']]);
    assert.equal(customerModules(same)[0].notChecked, PHRASES['lockfile-missing'], 'control: same kind collapses to once');
  });
  it('neutral "not checked" never swallows a structured reasonKind; control: with no kind it stays "not checked"', () => {
    assert.equal(customerReason('not checked', 'm', undefined, 'offline'), PHRASES.offline);
    assert.equal(customerReason('NOT CHECKED', 'm', undefined, 'offline'), PHRASES.offline);
    assert.equal(customerReason('not checked'), 'not checked');
    assert.equal(customerReason('not checked', 'm', undefined, 'unavailable'), 'not checked');
  });
  it('neutralReason slices using the caller max, not hardcoded 160; control: short text stays whole', () => {
    assert.equal(neutralReason('alpha beta gamma delta', 10), 'alpha beta …');
    assert.equal(neutralReason('alpha beta gamma delta', 8), 'alpha …');
    assert.equal(neutralReason('alpha beta', 10), 'alpha beta');
  });
});

describe('only allowlisted text reaches a customer surface', () => {
  const mk = (module, error, extra) => ({ module, passedChecks: 1, errors: 0, warnings: 0, infoFindings: 0, checks: [], duration: 3, status: 'skipped', skipKind: 'not_checked', error: `NOT CHECKED: ${error}`, ...extra });
  const surfaces = (results) => {
    const { modules } = translateSummary({ results });
    const scan = { status: 'complete', modules, totalIssues: 0, findings: [] };
    return { status: buildDescription(scan), comment: notCheckedLines(scan, modules).join('\n'), sentence: notCheckedSentence(scan) || '', modules };
  };
  // The messages src/modules/ai-review.js and src/modules/rollback-honesty.js write, and a spawn failure with a box path.
  const RAW = [
    ['aiReview', 'AI code review skipped — set ANTHROPIC_API_KEY to enable', /anthropic|api.?key/i],
    ['rollbackHonesty', 'infra/deploy/acme-secret-customer.yml: rollback branches not examined: judging its rollback branches would exceed the work limit for one file', /acme|infra|yml/i],
    ['tools', 'spawn /opt/gatetest/node_modules/.bin/tool ENOENT', /opt|enoent|node.modules|spawn/i],
  ];
  for (const [module, raw, leak] of RAW) {
    for (const extra of [{}, { passedChecks: 0 }]) {
      it(`${module} (${extra.passedChecks === 0 ? 'zero checks' : 'marker check'}): the module is named, its raw words are on no surface`, () => {
        const s = surfaces([mk(module, raw, extra)]);
        for (const k of ['status', 'comment', 'sentence']) {
          assert.match(s[k], new RegExp(module), k);
          assert.doesNotMatch(s[k], leak, `${k}: ${s[k]}`);
        }
      });
    }
  }
  it('control: an allowlisted reason reaches all three surfaces whole', () => {
    const s = surfaces([mk('cveFeed', '2 advisories without detail')]);
    for (const k of ['status', 'comment', 'sentence']) assert.match(s[k], /2 advisories without detail/, k);
    const n = surfaces([mk('envIntegrity', 'produced no checks', { passedChecks: 0 })]);
    for (const k of ['status', 'comment', 'sentence']) assert.match(n[k], /ran, produced no checks/, k);
  });
  it('every code sentence survives being routed through customerReason again', () => {
    for (const text of Object.values(PHRASES)) assert.equal(customerReason(text), text);
  });
  it('the commit status keeps the issue count in 140 characters: reasons go first, then names', () => {
    const many = Array.from({ length: 12 }, (_, i) => mk(`moduleWithALongName${i}`, '2 advisories without detail'));
    const s = surfaces(many).status;
    assert.ok(s.length <= 140, s);
    assert.match(s, /0 of 12 modules passed, 12 not checked \(moduleWithALongName0, .*\+\d+ more\) — 0 issues found · advisory mode$/);
    assert.doesNotMatch(s, /advisories/);
    assert.match(surfaces([mk('cveFeed', '2 advisories without detail')]).status, /\(cveFeed: 2 advisories without detail\) — 0 issues found/, 'control: one short reason is kept');
  });
  it('control: a module with no skip reason keeps the class fallback', () => {
    assert.match(notCheckedSentence({ modules: [{ name: 'x', status: 'passed', notChecked: 'NOT CHECKED: whatever' }] }), /not checked on this scan/);
  });
});

// envIntegrity: "inspected, found nothing in this change" and "inspected nothing" are different answers
// (audit 2026-11-30 A5: 308 of 2920 diff scans filed it "produced no checks").
describe('envIntegrity records what it did', () => {
  async function runEnv(files, options) {
    const dir = makeTempDir('gt-env-int-');
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const runner = new GateTestRunner(new GateTestConfig(dir), options);
    let summary;
    runner.on('suite:end', (s) => { summary = s; });
    runner.register('envIntegrity', new EnvIntegrityModule());
    await runner.run(['envIntegrity']);
    return summary.results[0];
  }
  const DUP = 'A=1\nB=2\nA=3\n';
  it('a diff scan whose changed files miss the env file keeps an inspected record (was: zero checks)', async () => {
    const r = await runEnv({ '.env.example': DUP, 'src/a.js': 'x\n' }, { diffOnly: true, changedFiles: ['src/a.js'] });
    assert.notEqual(r.status, 'skipped');
    assert.ok(r.checks.length >= 1, 'a module that inspected files records a check');
    assert.ok(r.checks.some((c) => c.name === 'env-integrity-inspected' && /1 env file\(s\) inspected/.test(c.message)));
    assert.equal(r.checks.filter((c) => c.passed === false).length, 0, 'the finding in the untouched file is scoped out');
  });
  it('control: the same env file in the changed set still reports its finding', async () => {
    const r = await runEnv({ '.env.example': DUP }, { diffOnly: true, changedFiles: ['.env.example'] });
    assert.ok(r.checks.some((c) => c.passed === false));
  });
  it('a repo with no env file says NOT CHECKED (not applicable) with its reason', async () => {
    const r = await runEnv({ 'src/a.js': 'x\n' });
    assert.equal(r.status, 'skipped');
    assert.equal(r.skipKind, 'not_applicable');
    assert.match(String(r.error), /no \.env files in this repository/);
  });
  it('control: a clean env file passes and says how many it inspected', async () => {
    const r = await runEnv({ '.env.example': 'A=1\nB=2\n' });
    assert.equal(r.status, 'passed');
    assert.ok(r.checks.some((c) => c.name === 'env-integrity-inspected'));
  });
});
