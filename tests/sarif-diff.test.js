'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const {
  SARIF_VERSION,
  MAX_SARIF_BYTES,
  extractSarifFindings,
  computeFindingFingerprint,
  diffSarifReports,
  diffSarifFiles,
  renderSarifDiffMarkdown,
} = require('../src/core/sarif-diff');

function makeSarif(results, opts = {}) {
  const run = {
    tool: {
      driver: {
        name: opts.toolName || 'GateTest Sovereign',
        rules: opts.rules || [],
      },
    },
    results,
  };
  if (opts.invocations !== undefined) run.invocations = opts.invocations;
  return {
    version: opts.version !== undefined ? opts.version : SARIF_VERSION,
    runs: opts.runs !== undefined ? opts.runs : [run],
  };
}

function makeResult(opts = {}) {
  const {
    ruleId = 'sec/sql-injection',
    uri = 'src/db/query.js',
    startLine = 12,
    message = 'Unsanitized query interpolation',
    snippet = 'db.query(`SELECT * FROM users WHERE id = ${req.params.id}`)',
    partialFingerprints,
    kind,
  } = opts;
  const hasExplicitLevel = Object.prototype.hasOwnProperty.call(opts, 'level');
  const level = hasExplicitLevel ? opts.level : 'error';
  const res = {
    ruleId,
    ...(level !== undefined ? { level } : {}),
    message: { text: message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri },
          region: {
            startLine,
            ...(snippet !== undefined ? { snippet: { text: snippet } } : {}),
          },
        },
      },
    ],
  };
  if (partialFingerprints !== undefined) res.partialFingerprints = partialFingerprints;
  if (kind !== undefined) res.kind = kind;
  return res;
}

describe('extractSarifFindings & computeFindingFingerprint', () => {
  it('validates SARIF 2.1.0 structure, normalizes paths/levels, and extracts findings', () => {
    const sarif = makeSarif([
      makeResult({ uri: '.\\src\\api\\auth.js', startLine: 18, level: 'error' }),
      makeResult({ ruleId: 'style/unused', level: undefined, uri: 'file:///src/util.js', startLine: 7, message: 'Unused helper' }),
      makeResult({ ruleId: 'info/note', level: 'none', uri: 'src/index.js', startLine: 3, message: 'Info note' }),
      makeResult({ ruleId: 'check/pass', kind: 'pass', uri: 'src/ok.js', startLine: 1, message: 'Passed check' }),
    ], {
      rules: [{ id: 'style/unused', defaultConfiguration: { level: 'note' } }],
    });

    const out = extractSarifFindings(sarif);
    assert.equal(out.ok, true);
    assert.equal(out.valid, true);
    assert.equal(out.complete, true);
    assert.equal(out.findings.length, 3);
    assert.equal(out.findings[0].filePath, 'src/api/auth.js');
    assert.equal(out.findings[0].level, 'error');
    assert.equal(out.findings[1].filePath, 'src/util.js');
    assert.equal(out.findings[1].level, 'note');
    assert.equal(out.findings[2].level, 'note');
    assert.match(out.findings[0].fingerprint, /^[0-9a-f]{64}$/);
  });

  it('rejects non-2.1.0 versions, missing runs arrays, and incomplete invocations', () => {
    const badVersion = extractSarifFindings({ version: '2.0.0', runs: [] });
    assert.equal(badVersion.ok, false);
    assert.equal(badVersion.valid, false);

    const badRuns = extractSarifFindings({ version: '2.1.0', runs: null });
    assert.equal(badRuns.ok, false);
    assert.equal(badRuns.valid, false);

    const erroredRun = extractSarifFindings(makeSarif([], {
      invocations: [{ executionSuccessful: false }],
    }));
    assert.equal(erroredRun.ok, false);
    assert.equal(erroredRun.valid, true);
    assert.equal(erroredRun.complete, false);
    assert.equal(erroredRun.executionSuccessful, false);
    assert.equal(erroredRun.incompleteRuns.length, 1);
  });

  it('produces line-shift-resistant SHA-256 fingerprints using partialFingerprints or normalized snippet/message', () => {
    const base = {
      ruleId: 'sec/xss',
      filePath: './src/ui/render.js',
      startLine: 10,
      snippet: '  el.innerHTML = userInput;  ',
      message: 'Unsafe innerHTML assignment',
    };
    const shifted = {
      ruleId: 'sec/xss',
      filePath: 'src\\ui\\render.js',
      startLine: 60,
      snippet: 'el.innerHTML = userInput;',
      message: 'Different wording does not matter when snippet matches',
    };
    assert.equal(computeFindingFingerprint(base), computeFindingFingerprint(shifted));

    const pfA = computeFindingFingerprint({
      ruleId: 'sec/ssrf',
      filePath: 'src/net.js',
      startLine: 15,
      message: 'Old message',
      partialFingerprints: { primaryLocationLineHash: 'abc123', extra: 'v1' },
    });
    const pfB = computeFindingFingerprint({
      ruleId: 'sec/ssrf',
      filePath: 'src/net.js',
      startLine: 95,
      message: 'Edited message',
      partialFingerprints: { extra: 'v1', primaryLocationLineHash: 'abc123' },
    });
    assert.equal(pfA, pfB);
    assert.match(pfA, /^[0-9a-f]{64}$/);
  });
});

describe('diffSarifReports — line-shift resistance, regressions, burndown, multiset & four-state verdicts', () => {
  it('treats an existing finding shifted down 40 lines as persistent, NOT a new regression (PASSED)', () => {
    const baseline = makeSarif([
      makeResult({ ruleId: 'sec/sql-injection', level: 'error', uri: 'src/db/query.js', startLine: 14 }),
    ]);
    const current = makeSarif([
      makeResult({ ruleId: 'sec/sql-injection', level: 'error', uri: 'src/db/query.js', startLine: 54 }),
    ]);

    const diff = diffSarifReports(baseline, current);
    assert.equal(diff.verdict, 'PASSED');
    assert.equal(diff.newFindings.length, 0);
    assert.equal(diff.fixedFindings.length, 0);
    assert.equal(diff.persistentFindings.length, 1);
    assert.equal(diff.persistentFindings[0].startLine, 54);
    assert.equal(diff.persistentFindings[0].baselineStartLine, 14);
    assert.equal(diff.deltaTotal, 0);
    assert.equal(diff.burndownRatePct, 0);
  });

  it('blocks on a real new error regression (BLOCKED) and distinguishes ADVISORY warnings vs failOnWarning', () => {
    const baseline = makeSarif([
      makeResult({ ruleId: 'sec/sql-injection', level: 'error', uri: 'src/db.js', startLine: 10 }),
    ]);
    const withNewError = makeSarif([
      makeResult({ ruleId: 'sec/sql-injection', level: 'error', uri: 'src/db.js', startLine: 10 }),
      makeResult({
        ruleId: 'sec/cmd-exec',
        level: 'error',
        uri: 'src/shell.js',
        startLine: 22,
        snippet: 'execSync(req.query.cmd)',
        message: 'Command injection via shell execution',
      }),
    ]);

    const blocked = diffSarifReports(baseline, withNewError);
    assert.equal(blocked.verdict, 'BLOCKED');
    assert.equal(blocked.newFindings.length, 1);
    assert.equal(blocked.newBlockingCount, 1);
    assert.equal(blocked.newAdvisoryCount, 0);
    assert.equal(blocked.deltaTotal, 1);
    assert.equal(blocked.deltaBlocking, 1);
    assert.equal(blocked.burndownRatePct, -100);

    const withNewWarning = makeSarif([
      makeResult({ ruleId: 'sec/sql-injection', level: 'error', uri: 'src/db.js', startLine: 10 }),
      makeResult({
        ruleId: 'perf/sync-io',
        level: 'warning',
        uri: 'src/files.js',
        startLine: 9,
        snippet: 'fs.readFileSync(p)',
        message: 'Synchronous file read in request handler',
      }),
    ]);

    const advisory = diffSarifReports(baseline, withNewWarning);
    assert.equal(advisory.verdict, 'ADVISORY');
    assert.equal(advisory.newBlockingCount, 0);
    assert.equal(advisory.newAdvisoryCount, 1);

    const strictWarn = diffSarifReports(baseline, withNewWarning, { failOnWarning: true });
    assert.equal(strictWarn.verdict, 'BLOCKED');
    assert.equal(strictWarn.newBlockingCount, 1);
    assert.equal(strictWarn.newAdvisoryCount, 0);
  });

  it('reports PASSED and positive burndownRatePct when findings are fixed', () => {
    const baseline = makeSarif([
      makeResult({ ruleId: 'sec/sql-injection', level: 'error', uri: 'src/a.js', startLine: 10, snippet: 'q1' }),
      makeResult({ ruleId: 'sec/sql-injection', level: 'error', uri: 'src/b.js', startLine: 20, snippet: 'q2' }),
      makeResult({ ruleId: 'sec/xss', level: 'warning', uri: 'src/c.js', startLine: 30, snippet: 'x1' }),
      makeResult({ ruleId: 'sec/xss', level: 'warning', uri: 'src/d.js', startLine: 40, snippet: 'x2' }),
    ]);
    const current = makeSarif([
      makeResult({ ruleId: 'sec/sql-injection', level: 'error', uri: 'src/a.js', startLine: 15, snippet: 'q1' }),
      makeResult({ ruleId: 'sec/xss', level: 'warning', uri: 'src/c.js', startLine: 30, snippet: 'x1' }),
    ]);

    const diff = diffSarifReports(baseline, current);
    assert.equal(diff.verdict, 'PASSED');
    assert.equal(diff.newFindings.length, 0);
    assert.equal(diff.fixedFindings.length, 2);
    assert.equal(diff.persistentFindings.length, 2);
    assert.equal(diff.deltaTotal, -2);
    assert.equal(diff.deltaBlocking, -1);
    assert.equal(diff.burndownRatePct, 50);
  });

  it('counts duplicate fingerprints accurately via multiset accounting', () => {
    const dup = (line) => makeResult({
      ruleId: 'sec/hardcoded-secret',
      level: 'error',
      uri: 'src/config.js',
      startLine: line,
      snippet: 'const token = "demo-placeholder";',
    });

    // 2 in baseline -> 3 in current => 2 persistent, 1 new (BLOCKED)
    const grew = diffSarifReports(
      makeSarif([dup(10), dup(20)]),
      makeSarif([dup(12), dup(22), dup(35)]),
    );
    assert.equal(grew.verdict, 'BLOCKED');
    assert.equal(grew.persistentFindings.length, 2);
    assert.equal(grew.newFindings.length, 1);
    assert.equal(grew.fixedFindings.length, 0);
    assert.equal(grew.newFindings[0].startLine, 35);

    // 3 in baseline -> 1 in current => 1 persistent, 2 fixed (PASSED)
    const shrank = diffSarifReports(
      makeSarif([dup(10), dup(20), dup(30)]),
      makeSarif([dup(50)]),
    );
    assert.equal(shrank.verdict, 'PASSED');
    assert.equal(shrank.persistentFindings.length, 1);
    assert.equal(shrank.newFindings.length, 0);
    assert.equal(shrank.fixedFindings.length, 2);
    assert.equal(shrank.deltaTotal, -2);
  });

  it('fails closed to NOT CHECKED when either baseline or current has executionSuccessful=false or invalid structure', () => {
    const clean = makeSarif([], { invocations: [{ executionSuccessful: true }] });
    const failed = makeSarif([], { invocations: [{ executionSuccessful: false }] });

    const r1 = diffSarifReports(clean, failed);
    assert.equal(r1.verdict, 'NOT CHECKED');
    assert.ok(r1.reasons.some((r) => r.includes('current incomplete')));

    const r2 = diffSarifReports(failed, clean);
    assert.equal(r2.verdict, 'NOT CHECKED');
    assert.ok(r2.reasons.some((r) => r.includes('baseline incomplete')));

    const r3 = diffSarifReports({ version: '1.0.0', runs: [] }, clean);
    assert.equal(r3.verdict, 'NOT CHECKED');
    assert.ok(r3.reasons.some((r) => r.includes('baseline invalid')));
  });
});

describe('diffSarifFiles — O_NOFOLLOW symlink refusal, malformed JSON, and valid file diffing', () => {
  it('diffs valid SARIF files on disk cleanly', (t) => {
    const dir = makeTempDir('gt-sarif-diff-ok-');
    t.after(() => removeTempDir(dir));

    const basePath = path.join(dir, 'baseline.sarif');
    const currPath = path.join(dir, 'current.sarif');
    fs.writeFileSync(basePath, JSON.stringify(makeSarif([
      makeResult({ ruleId: 'sec/xss', level: 'error', uri: 'src/view.js', startLine: 8 }),
    ])));
    fs.writeFileSync(currPath, JSON.stringify(makeSarif([])));

    const diff = diffSarifFiles(basePath, currPath);
    assert.equal(diff.verdict, 'PASSED');
    assert.equal(diff.fixedFindings.length, 1);
    assert.equal(diff.burndownRatePct, 100);
  });

  it('returns NOT CHECKED on malformed JSON, missing file, oversized file, and symlinks (O_NOFOLLOW)', (t) => {
    const dir = makeTempDir('gt-sarif-diff-fail-');
    t.after(() => removeTempDir(dir));

    const validPath = path.join(dir, 'valid.sarif');
    const badJsonPath = path.join(dir, 'bad.sarif');
    const missingPath = path.join(dir, 'does-not-exist.sarif');
    const linkPath = path.join(dir, 'symlink.sarif');

    fs.writeFileSync(validPath, JSON.stringify(makeSarif([])));
    fs.writeFileSync(badJsonPath, '{not valid json');
    fs.symlinkSync(validPath, linkPath);

    const malformed = diffSarifFiles(validPath, badJsonPath);
    assert.equal(malformed.verdict, 'NOT CHECKED');
    assert.ok(malformed.reasons.some((r) => r.includes('malformed JSON')));
    assert.equal(malformed.reasons.some((r) => r.includes(dir)), false, 'must not leak host path');

    const missing = diffSarifFiles(missingPath, validPath);
    assert.equal(missing.verdict, 'NOT CHECKED');
    assert.ok(missing.reasons.some((r) => r.includes('ENOENT')));

    const symlinked = diffSarifFiles(validPath, linkPath);
    assert.equal(symlinked.verdict, 'NOT CHECKED');
    assert.ok(symlinked.reasons.some((r) => r.includes('symlink rejected')));

    const capped = diffSarifFiles(validPath, validPath, { maxBytes: 10 });
    assert.equal(capped.verdict, 'NOT CHECKED');
    assert.ok(capped.reasons.some((r) => r.includes('byte limit')));
    assert.equal(MAX_SARIF_BYTES, 32 * 1024 * 1024);
  });
});

describe('renderSarifDiffMarkdown', () => {
  it('renders verdict badge, burndown metrics, and escaped new/fixed findings tables', () => {
    const diff = diffSarifReports(
      makeSarif([
        makeResult({ ruleId: 'sec/fixed-rule', level: 'error', uri: 'src/old.js', startLine: 5, message: 'Old | pipe\nline', snippet: 'old()' }),
      ]),
      makeSarif([
        makeResult({ ruleId: 'sec/new-rule', level: 'error', uri: 'src/new.js', startLine: 19, message: 'New | finding', snippet: 'new()' }),
      ]),
    );

    const md = renderSarifDiffMarkdown(diff);
    assert.match(md, /\[BLOCKED\]/);
    assert.match(md, /\| Verdict \| \*\*BLOCKED\*\* \|/);
    assert.match(md, /New Findings \(Regressions\) \(1\)/);
    assert.match(md, /Fixed Findings \(Burndown\) \(1\)/);
    assert.match(md, /sec\/new-rule/);
    assert.match(md, /New \\\| finding/);
    assert.match(md, /Old \\\| pipe line/);

    const notCheckedMd = renderSarifDiffMarkdown(diffSarifReports(null, makeSarif([])));
    assert.match(notCheckedMd, /\[NOT CHECKED\]/);
    assert.match(notCheckedMd, /Fail-Closed Notice/);
  });
});
