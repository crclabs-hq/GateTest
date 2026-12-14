'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CLEANVUL_LIMITS: CORE_LIMITS } = require('../src/core/answer-key-stage2');
const { CLEANVUL_LIMITS, STAGE2_CLEANVUL_LIMITS, parseCodeqlExpected, loadCodeqlQueryTests, loadOpenssfCveBenchmark, filterCleanVulFixCommit, loadGhsaOsvFixPairs } = require('../scripts/lib/answer-key-stage2-loaders');
const { verifyTree, loadStage2Dataset } = require('../scripts/lib/answer-key-fetch');

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const MIT_TEXT = 'MIT License\n\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n';

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f316-s2-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('Control pair 1: CodeQL MIT query test loader (loadCodeqlQueryTests)', () => {
  it('parses valid .js + .expected (#select) into exact BAD/GOOD controls and picks distinct quiet.file even when vuln sorts before clean', () => withTmp((dir) => {
    writeFiles(dir, {
      LICENSE: MIT_TEXT,
      'Security/CWE-089/SqlInjection/athena.js': 'const q = "SELECT * FROM u WHERE id=" + req.query.id;\nconst ok = db.query("SELECT * FROM u WHERE id=?", [id]); // GOOD\n',
      'Security/CWE-089/SqlInjection/clean.js': 'module.exports = (db, id) => db.query("SELECT 1 WHERE id=?", [id]);\n',
      'Security/CWE-089/SqlInjection/SqlInjection.expected': 'edges\n| athena.js:1:10:1:20 | src | athena.js:1:30:1:50 | sink |\n#select\n| athena.js:1:11:1:52 | q | athena.js:1:40:1:52 | req.query.id | SQL injection |\n',
    });
    const res = loadCodeqlQueryTests(dir, { sha: SHA_A, license: 'MIT' });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.badCases.length, 1);
    assert.deepEqual(
      { label: res.badCases[0].label, file: res.badCases[0].file, line: res.badCases[0].line, cwe: res.badCases[0].cwe, language: res.badCases[0].language },
      { label: 'BAD', file: 'Security/CWE-089/SqlInjection/athena.js', line: 1, cwe: '89', language: 'javascript' },
    );
    assert.equal(res.goodCases.length, 2);
    assert.equal(res.pairs.length, 1);
    assert.equal(res.pairs[0].controls.positive.file, 'Security/CWE-089/SqlInjection/athena.js');
    assert.equal(res.pairs[0].controls.quiet.file, 'Security/CWE-089/SqlInjection/clean.js');
    assert.notEqual(res.pairs[0].controls.quiet.file, res.pairs[0].controls.positive.file);
  }));

  it('fails closed (NOT CHECKED) with 0 GOOD mislabels on corrupt/traversal/missing-ref/OOB .expected, missing .expected, non-MIT, or unpinned SHA', () => withTmp((dir) => {
    writeFiles(dir, { LICENSE: MIT_TEXT, 'Security/CWE-089/vuln.js': 'eval(req.body.x);\n', 'Security/CWE-089/clean.js': 'const x = 1;\n' });
    assert.equal(loadCodeqlQueryTests(dir, { sha: SHA_A, license: 'MIT' }).status, 'NOT CHECKED');
    assert.equal(loadCodeqlQueryTests(dir, { sha: 'deadbeef', license: 'MIT' }).status, 'NOT CHECKED');

    // Corrupt .expected must fail closed and produce ZERO GOOD mislabels.
    writeFiles(dir, { 'Security/CWE-089/Sql.expected': '| not-a-valid-location | garbage |\n' });
    const corrupt = loadCodeqlQueryTests(dir, { sha: SHA_A, license: 'MIT' });
    assert.equal(corrupt.status, 'NOT CHECKED');
    assert.equal(corrupt.goodCases.length, 0);
    assert.equal(corrupt.badCases.length, 0);

    // Path traversal, leading '/', reversed endLine, and missing file reference fail closed.
    assert.equal(parseCodeqlExpected('| ../escape.js:1:1:1:5 | bad |\n').ok, false);
    assert.equal(parseCodeqlExpected('| /abs/vuln.js:1:1:1:5 | bad |\n').ok, false);
    assert.equal(parseCodeqlExpected('| vuln.js:5:1:2:1 | reversed |\n').ok, false);
    writeFiles(dir, { 'Security/CWE-089/Sql.expected': '| ghost.js:1:1:1:5 | missing |\n' });
    assert.equal(loadCodeqlQueryTests(dir, { sha: SHA_A, license: 'MIT' }).status, 'NOT CHECKED');
    writeFiles(dir, { 'Security/CWE-089/Sql.expected': '| vuln.js:1:1:999:5 | oob |\n' });
    assert.equal(loadCodeqlQueryTests(dir, { sha: SHA_A, license: 'MIT' }).status, 'NOT CHECKED');

    writeFiles(dir, { LICENSE: 'GNU GENERAL PUBLIC LICENSE Version 3\n', 'Security/CWE-089/Sql.expected': '| vuln.js:1:1:1:16 | alert |\n' });
    assert.equal(loadCodeqlQueryTests(dir, { sha: SHA_A }).status, 'NOT CHECKED');
    assert.equal(loadCodeqlQueryTests(dir, { sha: SHA_A, license: 'GPL-3.0' }).status, 'NOT CHECKED');
  }));
});

describe('Control pair 2: OpenSSF CVE Benchmark loader (loadOpenssfCveBenchmark)', () => {
  it('parses valid CVE-*.json (flat and nested schemas) into exact prePatch/postPatch pairs with CWE', () => withTmp((dir) => {
    writeFiles(dir, {
      'CVEs/CVE-2021-23337.json': JSON.stringify({ cve: 'CVE-2021-23337', prePatch: SHA_A, postPatch: SHA_B, cwe: 'CWE-094', language: 'javascript', repoUrl: 'https://github.com/lodash/lodash' }),
      'CVEs/CVE-2019-10744.json': JSON.stringify({ CVE: 'CVE-2019-10744', repository: 'https://github.com/lodash/lodash.git', prePatch: { commit: SHA_A, weaknesses: [{ location: { file: 'lodash.js', line: 6608 } }] }, postPatch: { commit: SHA_B }, CWEs: ['CWE-094', 'CWE-079'] }),
    });
    const res = loadOpenssfCveBenchmark(dir);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.pairs.length, 2);
    const p1 = res.pairs.find((p) => p.cve === 'CVE-2021-23337');
    assert.deepEqual({ prePatch: p1.prePatch, postPatch: p1.postPatch, cwe: p1.cwe, language: p1.language }, { prePatch: SHA_A, postPatch: SHA_B, cwe: '94', language: 'javascript' });
    const p2 = res.pairs.find((p) => p.cve === 'CVE-2019-10744');
    assert.deepEqual(p2.cwes, ['79', '94']);
    assert.equal(p2.language, 'javascript');
  }));

  it('fails closed (NOT CHECKED) on missing commit SHA or malformed JSON metadata', () => withTmp((dir) => {
    writeFiles(dir, {
      'CVEs/CVE-2022-0001.json': JSON.stringify({ cve: 'CVE-2022-0001', prePatch: SHA_A, cwe: 'CWE-89', language: 'javascript', repoUrl: 'https://github.com/org/repo' }),
      'CVEs/CVE-2022-0002.json': '{not-valid-json',
    });
    const res = loadOpenssfCveBenchmark(dir);
    assert.equal(res.status, 'NOT CHECKED');
    assert.equal(res.pairs.length, 0);
    assert.equal(res.unchecked.length, 2);
    assert.ok(res.unchecked.every((u) => u.status === 'NOT CHECKED'));
    assert.ok(res.unchecked[0].reasons.some((r) => /postPatch/i.test(r)));
  }));
});

describe('Control pair 3: GHSA/OSV CleanVul fix-commit filter & Stage 2 wiring', () => {
  it('shares canonical CLEANVUL_LIMITS and enforces exact CleanVul accept/reject counters', () => {
    assert.strictEqual(CLEANVUL_LIMITS, CORE_LIMITS);
    assert.strictEqual(STAGE2_CLEANVUL_LIMITS, CORE_LIMITS);
    assert.deepEqual(CLEANVUL_LIMITS, { maxFiles: 3, maxHunks: 5, maxChangedLines: 120 });
    const records = [
      { id: 'GHSA-sqli-ok', cwe: 'CWE-89', prePatch: SHA_A, postPatch: SHA_B, files: ['src/db.js'], hunks: 2, changedLines: 14 },
      { id: 'GHSA-bump-pkg', cwe: 'CWE-89', prePatch: SHA_A, postPatch: SHA_B, diff: '+++ b/package.json\n@@ -1,3 +1,3 @@\n-  "lodash": "4.17.15"\n+  "lodash": "4.17.21"\n' },
      { id: 'GHSA-refactor', cwe: 'CWE-79', prePatch: SHA_A, postPatch: SHA_B, files: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js', 'src/f.js', 'src/g.js', 'src/h.js'], hunks: 8, changedLines: 400 },
      { id: 'GHSA-doctest', cwe: 'CWE-78', prePatch: SHA_A, postPatch: SHA_B, files: ['README.md', 'tests/cmd.test.js'], hunks: 2, changedLines: 18 },
      { id: 'GHSA-nocwe', prePatch: SHA_A, postPatch: SHA_B, files: ['src/auth.js'], hunks: 1, changedLines: 6 },
    ];
    assert.equal(filterCleanVulFixCommit(records[0]).accepted, true);
    assert.deepEqual(filterCleanVulFixCommit(records[1]).reasons, ['version_bump_only']);
    assert.deepEqual(filterCleanVulFixCommit(records[2]).reasons, ['large_refactor']);
    assert.deepEqual(filterCleanVulFixCommit(records[3]).reasons, ['no_code_change']);
    assert.deepEqual(filterCleanVulFixCommit(records[4]).reasons, ['missing_cwe']);
    assert.deepEqual(filterCleanVulFixCommit({ id: 'H6', cwe: '89', files: ['src/x.js'], hunks: 6, changedLines: 10 }).reasons, ['large_refactor']);
    const out = loadGhsaOsvFixPairs(records, { mappedCwes: ['89', '79', '78'] });
    assert.equal(out.status, 'PASSED');
    assert.equal(out.accepted.length, 1);
    assert.deepEqual(out.rejectionCounts, { version_bump_only: 1, large_refactor: 1, no_code_change: 1, missing_cwe: 1 });
  });

  it('fails closed (NOT CHECKED) when advisory directory mixes valid and corrupt JSON without corrupting rejectionCounts', () => withTmp((dir) => {
    writeFiles(dir, {
      'ok.json': JSON.stringify({ id: 'GHSA-ok', cwe: 'CWE-89', prePatch: SHA_A, postPatch: SHA_B, files: ['src/db.js'], hunks: 1, changedLines: 5 }),
      'corrupt.json': '{broken',
    });
    const out = loadGhsaOsvFixPairs(dir);
    assert.equal(out.status, 'NOT CHECKED');
    assert.equal(out.accepted.length, 1);
    assert.equal(out.unchecked.length, 1);
    assert.equal(out.unchecked[0].status, 'NOT CHECKED');
    assert.deepEqual(out.rejectionCounts, { version_bump_only: 0, large_refactor: 0, no_code_change: 0, missing_cwe: 0 });
  }));

  it('wires loadStage2Dataset (validates kind up front, supports string path records) and verifyTree handles missing dir without TypeError', () => withTmp((dir) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'reliability-corpus', 'answer-keys', 'datasets.json'), 'utf8'));
    const byId = Object.fromEntries(manifest.datasets.map((d) => [d.id, d]));
    for (const id of ['codeql-query-tests-mit', 'openssf-cve-benchmark', 'ghsa-osv-cleanvul']) {
      assert.ok(byId[id] && byId[id].stage === 2 && byId[id].optIn === true && byId[id].status === 'not-checked', id);
    }
    assert.throws(() => verifyTree({ sha: SHA_A }, path.join(dir, 'nonexistent-dir')), /not the pinned/);
    assert.equal(loadStage2Dataset({ id: 'x', kind: 'unknown', url: 'https://invalid.local/never-called', sha: SHA_A }).status, 'NOT CHECKED');
    const recFile = path.join(dir, 'recs.json');
    fs.writeFileSync(recFile, JSON.stringify([{ id: 'OSV-1', cwe: '89', files: ['src/query.py'], hunks: 1, changedLines: 8 }]), 'utf8');
    const dispatched = loadStage2Dataset(byId['ghsa-osv-cleanvul'], { records: recFile });
    assert.equal(dispatched.status, 'PASSED');
    assert.equal(dispatched.datasetId, 'ghsa-osv-cleanvul');
  }));
});
