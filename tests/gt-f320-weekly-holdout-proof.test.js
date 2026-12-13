'use strict';

/**
 * Control-pair tests for GT-F.320 (weekly unseen holdout manifest + blocking
 * extraction) and GT-F.321 (multi-repo holdout sample blind packet export &
 * dual-judge import).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { auditRepoHoldoutState } = require('../src/core/weekly-holdout-job');
const { LIST_PATH, readList, validateList } = require('../scripts/lib/holdout-list');
const { countUnparsedFiles, extractBlockingFindings, buildHoldoutSample, main: holdoutMain } = require('../scripts/holdout-scan');
const { run: runJudge, loadHoldoutSampleItems } = require('../scripts/judge-findings');

function withTmpDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function withTmpDirAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('GT-F.320 live holdout manifest & strict-manifest control pair', () => {
  it('positive control: live reliability-corpus/holdout/list.json passes strict manifest & repo holdout audit', () => {
    const audit = auditRepoHoldoutState(ROOT);
    assert.equal(audit.status, 'PASSED');
    assert.equal(audit.valid, true);
    assert.equal(audit.repoCount, 30);
    assert.equal(audit.checks.validWeek, true);
    assert.equal(audit.checks.hasSeed, true);
    assert.equal(audit.checks.allPinnedSha, true);
    assert.equal(audit.checks.zeroTuningContamination, true);
    assert.equal(audit.checks.freshVsPreviousWeeks, true);
    assert.deepEqual(audit.violations, []);

    const list = readList(LIST_PATH, { strict: true });
    assert.equal(list.repos.length, 30);
    assert.ok(typeof list.seed === 'string' && list.seed.length > 0);
  });

  it('negative controls: missing seed fails strict mode; tuning repo overlap is refused', () => {
    const live = JSON.parse(fs.readFileSync(LIST_PATH, 'utf8'));
    const noSeed = JSON.parse(JSON.stringify(live));
    delete noSeed.seed;
    const seedErrors = validateList(noSeed, { strict: true });
    assert.ok(seedErrors.some((e) => e.includes('MISSING_SEED')));

    const contaminated = JSON.parse(JSON.stringify(live));
    contaminated.repos[0] = {
      id: 'expressjs_express',
      url: 'https://github.com/expressjs/express',
      sha: 'a'.repeat(40),
      language: 'js-ts',
      why: 'planted tuning repo overlap',
    };
    const contamErrors = validateList(contaminated, { strict: true });
    assert.ok(contamErrors.some((e) => e.includes('TUNING_CONTAMINATION')));

    withTmpDir('gt-f320-neg-', (tmp) => {
      const badFile = path.join(tmp, 'bad.json');
      fs.writeFileSync(badFile, JSON.stringify(contaminated));
      assert.throws(() => holdoutMain(['--list', badFile, '--dry-run', '--strict-manifest']), /TUNING_CONTAMINATION/);
    });
  });
});

describe('GT-F.320 extractBlockingFindings & countUnparsedFiles control pair', () => {
  it('keeps canonical blocking findings and rejects suppressed, overridden, model-verdict, softened, and warning checks even if wouldBlock is true', () => {
    const repoRow = { id: 'acme_demo', sha: 'b'.repeat(40) };
    const report = {
      unparsedFiles: 0,
      results: [{
        module: 'security',
        checks: [
          // Positive control 1: real report deterministic blocking check
          { name: 'ci-security:branch-pin:.github/workflows/ci.yml:12', file: '.github/workflows/ci.yml', line: 12, passed: false, severity: 'error', confidence: 1, verdictSource: 'deterministic', wouldBlock: true, message: 'branch pin' },
          // Positive control 2: explicit error check without wouldBlock
          { name: 'a11y:img-alt:src/App.jsx:5', file: 'src/App.jsx', line: 5, passed: false, severity: 'error', blocking: true, message: 'missing alt' },
          // Negative control 1: suppressed check carrying wouldBlock: true must NOT bypass isBlockingCheck
          { name: 'security:eval:src/suppressed.js:2', file: 'src/suppressed.js', line: 2, passed: false, severity: 'error', confidence: 1, suppressed: true, wouldBlock: true, message: 'suppressed' },
          // Negative control 2: overridden check carrying wouldBlock: true must NOT bypass isBlockingCheck
          { name: 'security:eval:src/overridden.js:2', file: 'src/overridden.js', line: 2, passed: false, severity: 'error', confidence: 1, overriddenBy: 'accepted-risk-1', wouldBlock: true, message: 'overridden' },
          // Negative control 3: model-verdict check carrying wouldBlock: true must NOT bypass isBlockingCheck
          { name: 'ai-review:bug:src/model.js:2', file: 'src/model.js', line: 2, passed: false, severity: 'error', confidence: 1, verdictSource: 'model', wouldBlock: true, message: 'model opinion' },
          // Negative control 4: softened error (wouldBlock: false)
          { name: 'security:eval:test/fixture.js:3', file: 'test/fixture.js', line: 3, passed: false, severity: 'error', confidence: 0.4, wouldBlock: false, message: 'softened' },
          // Negative control 5: low confidence without wouldBlock/blocking
          { name: 'security:eval:test/low.js:4', file: 'test/low.js', line: 4, passed: false, severity: 'error', confidence: 0.3, message: 'low confidence' },
          // Negative control 6: warning severity
          { name: 'secrets:generic:README.md:9', file: 'README.md', line: 9, passed: false, severity: 'warning', confidence: 1, wouldBlock: false, message: 'doc warning' },
          // Negative control 7: notChecked check
          { name: 'security:env-exfil-not-checked:src/types.ts', file: 'src/types.ts', passed: false, notChecked: true, severity: 'error', confidence: 1, wouldBlock: true, message: 'not checked' },
        ],
      }],
    };
    const extracted = extractBlockingFindings(report, repoRow);
    assert.equal(extracted.unparsedFiles, 1, 'notChecked check on src/types.ts counted honestly');
    assert.equal(extracted.findings.length, 2);
    assert.deepEqual(extracted.findings.map((f) => f.ruleId), ['ci-security:branch-pin', 'a11y:img-alt']);
  });

  it('counts summary.notChecked file skips and per-module parse/parser notChecked checks without double-counting, forcing sample NOT CHECKED', () => {
    const cleanReport = {
      summary: { notChecked: [] },
      results: [{
        module: 'secrets',
        checks: [
          // Non-file environment skip (shallow clone history) is not an unparsed source file
          { name: 'secrets:history', passed: true, notChecked: true, partial: true, severity: 'info', message: 'history not read: shallow clone' },
        ],
      }],
    };
    assert.equal(countUnparsedFiles(cleanReport), 0);

    const partialReport = {
      summary: {
        notChecked: [
          { kind: 'file-too-large', path: 'dist/bundle.min.js', bytes: 2000000, limitBytes: 1048576 },
        ],
      },
      results: [
        {
          module: 'crossFileTaint',
          checks: [
            { name: 'cross-file-taint:not-checked', passed: true, notChecked: true, partial: true, status: 'parse_error', files: ['src/a.js', 'src/b.js'], unparsedCount: 2, message: 'could not inspect 2 file(s)' },
            // Duplicate path dist/bundle.min.js already in summary.notChecked must not double-count
            { name: 'cross-file-taint:not-checked', passed: true, notChecked: true, partial: true, status: 'not_checked_minified', files: ['dist/bundle.min.js'], unparsedCount: 1, message: 'minified' },
          ],
        },
        {
          module: 'security',
          checks: [
            { name: 'security:env-exfil-not-checked:lib/types.ts', file: 'lib/types.ts', passed: false, notChecked: true, severity: 'info', message: 'needs typescript compiler' },
            { name: 'security:ast-security-not-checked', passed: true, notChecked: true, partial: true, severity: 'info', message: 'Red-team AST security analyzers: 1 file(s) could not be parsed and were not checked (lib/ns.ts)' },
          ],
        },
      ],
    };
    // Distinct unparsed files: dist/bundle.min.js, src/a.js, src/b.js, lib/types.ts, lib/ns.ts = 5
    assert.equal(countUnparsedFiles(partialReport), 5);

    withTmpDir('gt-f320-unparsed-', (tmp) => {
      const repoDir = path.join(tmp, 'acme_partial');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'scan-report.json'), JSON.stringify(partialReport));
      const rows = [{ id: 'acme_partial', sha: 'c'.repeat(40), status: 'scanned', scan: { status: 'scanned', report: 'scan-report.json' } }];
      const sample = buildHoldoutSample({ list: { week: '2026-W49', seed: 'seed-1' }, rows, outDir: tmp });
      assert.equal(sample.status, 'NOT CHECKED');
      assert.equal(sample.completeCoverage, false);
      assert.equal(sample.unparsedFiles, 5);
    });
  });
});

describe('GT-F.321 multi-repo holdout sample blind packet export & dual-judge import (control pair)', () => {
  it('exports blind packets across multiple repos with distinct opaque IDs, records missing checkouts as NOT CHECKED, and enforces strict dual-judge import', async () => {
    await withTmpDirAsync('gt-f321-holdout-', async (tmp) => {
      const repo1 = path.join(tmp, 'repo-alpha');
      const repo2 = path.join(tmp, 'repo-beta');
      fs.mkdirSync(path.join(repo1, 'src'), { recursive: true });
      fs.mkdirSync(path.join(repo2, 'src'), { recursive: true });
      // Intentionally identical relative path & code across two repos to verify repo-scoped identity separation
      const line1 = 'const x = eval(req.query.q);';
      fs.writeFileSync(path.join(repo1, 'src', 'index.js'), `function a(req) {\n  ${line1}\n  return x;\n}\n`);
      fs.writeFileSync(path.join(repo2, 'src', 'index.js'), `function b(req) {\n  ${line1}\n  return x;\n}\n`);

      const sampleFile = path.join(tmp, 'sample.json');
      const manifestFile = path.join(tmp, 'manifest.json');
      fs.writeFileSync(sampleFile, JSON.stringify({
        schema: 1,
        week: '2026-W49',
        seed: 'adr034-2026-W49',
        unparsedFiles: 4,
        totalFindings: 3,
        sampled: [
          { rule: 'inj:eval', repo: 'org_alpha', commit: '1'.repeat(40), file: 'src/index.js', line: 2, severity: 'error', message: 'eval of input' },
          { rule: 'inj:eval', repo: 'org_beta', commit: '2'.repeat(40), file: 'src/index.js', line: 2, severity: 'error', message: 'eval of input' },
          { rule: 'inj:eval', repo: 'org_missing', commit: '3'.repeat(40), file: 'src/index.js', line: 2, severity: 'error', message: 'eval of input' },
        ],
      }));
      fs.writeFileSync(manifestFile, JSON.stringify({
        schema: 1,
        week: '2026-W49',
        repos: [
          { id: 'org_alpha', checkout: repo1, status: 'scanned' },
          { id: 'org_beta', checkout: repo2, status: 'scanned' },
        ],
      }));

      // Negative control: missing --holdout-manifest fails loudly
      await assert.rejects(
        runJudge(['--holdout-sample', sampleFile, '--export-packets', path.join(tmp, 'bad-out')], { env: {}, log: () => {} }),
        /--holdout-sample and --holdout-manifest must be provided together/,
      );

      const loaded = loadHoldoutSampleItems(sampleFile, manifestFile);
      assert.equal(loaded.items.length, 3);
      assert.equal(loaded.items[2].root, null);

      const packetsDir = path.join(tmp, 'packets');
      const exp = await runJudge([
        '--export-packets', packetsDir,
        '--holdout-sample', sampleFile,
        '--holdout-manifest', manifestFile,
        '--date', '2026-12-14',
      ], { env: {}, log: () => {} });
      assert.equal(exp.exitCode, 0);
      assert.equal(exp.summary.exported, 2, 'two distinct repos with identical relative path must produce 2 distinct packets');
      assert.equal(exp.summary.unbuildable['checkout-not-in-manifest'], 1, 'missing checkout recorded honestly as NOT CHECKED');

      const aText = fs.readFileSync(path.join(packetsDir, 'judge-a.jsonl'), 'utf8');
      const bText = fs.readFileSync(path.join(packetsDir, 'judge-b.jsonl'), 'utf8');
      for (const text of [aText, bText]) {
        assert.equal(text.includes('org_alpha'), false);
        assert.equal(text.includes('org_beta'), false);
        assert.equal(text.includes('src/index.js'), false);
      }
      assert.equal(fs.existsSync(path.join(packetsDir, 'state.json')), false);
      assert.equal(fs.existsSync(path.join(packetsDir, '.private', 'state.json')), true);

      const ids = aText.trim().split('\n').slice(1).map((l) => JSON.parse(l).id);
      assert.equal(new Set(ids).size, 2);

      // Negative control: single judge (missing judge-b.out.jsonl) refused with exit 3
      const writeOut = (name, header, rows) => fs.writeFileSync(
        path.join(packetsDir, name),
        [header, ...rows].map((x) => JSON.stringify(x)).join('\n') + '\n',
      );
      writeOut('judge-a.out.jsonl', { judge: 'a', promptVersion: 'judge-v1' }, ids.map((id) => ({ id, label: 'TP', evidence: line1, reason: 'real eval' })));
      const singleRes = await runJudge([
        '--import-judgements', packetsDir,
        '--model', 'agent:judge-alpha', '--model-b', 'agent:judge-beta',
        '--strict-independence',
        '--out-dir', path.join(tmp, 'out-single'),
        '--date', '2026-12-14',
      ], { env: {}, log: () => {} });
      assert.equal(singleRes.exitCode, 3);
      assert.equal(singleRes.summary.agreed, 0);

      // Positive control: two independent judges with calibrated family emit verdicts + rollup
      writeOut('judge-b.out.jsonl', { judge: 'b', promptVersion: 'judge-v1' }, [
        { id: ids[0], label: 'TP', evidence: line1, reason: 'real eval' },
        { id: ids[1], label: 'FP', evidence: line1, reason: 'disputed case' },
      ]);
      const calFile = path.join(tmp, 'cal.json');
      fs.writeFileSync(calFile, JSON.stringify({
        schemaVersion: 1, promptVersion: 'judge-v1',
        models: { 'ai-a': 'agent:judge-alpha', 'ai-b': 'agent:judge-beta' },
        threshold: 0.95, minAgreed: 20,
        families: { inj: { agreed: 80, agreedCorrect: 80, agreedAccuracy: 1 } },
      }));
      const rollupOut = path.join(tmp, 'rollup.json');
      const dualRes = await runJudge([
        '--import-judgements', packetsDir,
        '--model', 'agent:judge-alpha', '--model-b', 'agent:judge-beta',
        '--calibration', calFile,
        '--strict-independence',
        '--out-dir', path.join(tmp, 'out-dual'),
        '--rollup-out', rollupOut,
        '--date', '2026-12-14',
      ], { env: {}, log: () => {} });
      assert.equal(dualRes.exitCode, 3, 'unparsedFiles from sample + unbuildable checkout force exit 3 even with calibration');
      assert.equal(dualRes.summary.agreed, 1);
      assert.equal(dualRes.summary.disputed, 1);
      assert.equal(dualRes.summary.unparsedFiles, 5, '1 unbuildable checkout + 4 sample unparsedFiles');
      const rollup = JSON.parse(fs.readFileSync(rollupOut, 'utf8'));
      assert.equal(rollup.status, 'NOT CHECKED');
      assert.equal(rollup.unparsedFiles, 5);
      assert.equal(rollup.rules['inj:eval'].agreed, 1);
      assert.equal(rollup.rules['inj:eval'].pendingAdjudication, 1);
      assert.equal(rollup.rules['inj:eval'].unparsedFiles, 5, 'sample unparsedFiles + unbuildable checkout carried into rollup');
      assert.ok(rollup.rules['inj:eval'].blockingReasons.includes('UNPARSED_FILES_PRESENT'));
    });
  });
});
