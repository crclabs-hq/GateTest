'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { STAGE2_CLEANVUL_LIMITS, loadCodeqlQueryTests, loadOpenssfCveBenchmark, filterCleanVulFixCommit, loadGhsaOsvFixPairs } = require('../scripts/lib/answer-key-stage2-loaders');
const { loadStage2Dataset } = require('../scripts/lib/answer-key-fetch');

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
  it('parses valid .js + .expected (#select) into exact BAD line cases & GOOD clean controls', () => withTmp((dir) => {
    writeFiles(dir, {
      LICENSE: MIT_TEXT,
      'Security/CWE-089/SqlInjection/vuln.js': 'const q = "SELECT * FROM u WHERE id=" + req.query.id;\nconst ok = db.query("SELECT * FROM u WHERE id=?", [id]); // GOOD\n',
      'Security/CWE-089/SqlInjection/clean.js': 'module.exports = (db, id) => db.query("SELECT 1 WHERE id=?", [id]);\n',
      'Security/CWE-089/SqlInjection/SqlInjection.expected': 'edges\n| vuln.js:1:10:1:20 | src | vuln.js:1:30:1:50 | sink |\n#select\n| vuln.js:1:11:1:52 | q | vuln.js:1:40:1:52 | req.query.id | SQL injection |\n',
    });
    const res = loadCodeqlQueryTests(dir, { sha: SHA_A, license: 'MIT' });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.badCases.length, 1);
    assert.deepEqual(
      { label: res.badCases[0].label, file: res.badCases[0].file, line: res.badCases[0].line, cwe: res.badCases[0].cwe, language: res.badCases[0].language },
      { label: 'BAD', file: 'Security/CWE-089/SqlInjection/vuln.js', line: 1, cwe: '89', language: 'javascript' },
    );
    assert.equal(res.goodCases.length, 2);
    assert.ok(res.goodCases.some((g) => g.file === 'Security/CWE-089/SqlInjection/clean.js' && g.line === null && g.vulnerable === false));
    assert.ok(res.goodCases.some((g) => g.file === 'Security/CWE-089/SqlInjection/vuln.js' && g.line === 2 && g.vulnerable === false));
    assert.equal(res.pairs.length, 1);
  }));

  it('fails closed (NOT CHECKED) on missing .expected, non-MIT license, or unpinned SHA', () => withTmp((dir) => {
    writeFiles(dir, { LICENSE: MIT_TEXT, 'Security/CWE-089/vuln.js': 'eval(req.body.x);\n' });
    const noExp = loadCodeqlQueryTests(dir, { sha: SHA_A, license: 'MIT' });
    assert.equal(noExp.status, 'NOT CHECKED');
    assert.match(noExp.reason, /\.expected/i);
    assert.equal(loadCodeqlQueryTests(dir, { sha: 'deadbeef', license: 'MIT' }).status, 'NOT CHECKED');
    writeFiles(dir, { LICENSE: 'GNU GENERAL PUBLIC LICENSE Version 3\n', 'Security/CWE-089/Sql.expected': '| vuln.js:1:1:1:16 | alert |\n' });
    const gplText = loadCodeqlQueryTests(dir, { sha: SHA_A });
    assert.equal(gplText.status, 'NOT CHECKED');
    assert.match(gplText.reason, /MIT/i);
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
  it('accepts focused 1-file 2-hunk SQLi fix and rejects version bump, large refactor, doc/test-only, and missing CWE with exact counters', () => {
    assert.deepEqual(STAGE2_CLEANVUL_LIMITS, { maxCodeFiles: 3, maxHunks: 6, maxChangedLines: 120 });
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
    const out = loadGhsaOsvFixPairs(records, { mappedCwes: ['89', '79', '78'] });
    assert.equal(out.status, 'PASSED');
    assert.equal(out.accepted.length, 1);
    assert.equal(out.accepted[0].id, 'GHSA-sqli-ok');
    assert.deepEqual(out.rejectionCounts, { version_bump_only: 1, large_refactor: 1, no_code_change: 1, missing_cwe: 1 });
  });

  it('wires loadStage2Dataset and exposes pinned honest Stage 2 catalog entries in datasets.json', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'reliability-corpus', 'answer-keys', 'datasets.json'), 'utf8'));
    const byId = Object.fromEntries(manifest.datasets.map((d) => [d.id, d]));
    for (const id of ['codeql-query-tests-mit', 'openssf-cve-benchmark', 'ghsa-osv-cleanvul']) {
      assert.ok(byId[id], `${id} present in datasets.json`);
      assert.equal(byId[id].stage, 2);
      assert.equal(byId[id].optIn, true);
      assert.equal(byId[id].status, 'not-checked');
    }
    const dispatched = loadStage2Dataset(byId['ghsa-osv-cleanvul'], { records: [{ id: 'OSV-1', cwe: '89', files: ['src/query.py'], hunks: 1, changedLines: 8 }] });
    assert.equal(dispatched.status, 'PASSED');
    assert.equal(dispatched.datasetId, 'ghsa-osv-cleanvul');
    assert.equal(loadStage2Dataset({ id: 'x', kind: 'unknown' }, { dir: os.tmpdir() }).status, 'NOT CHECKED');
  });
});
