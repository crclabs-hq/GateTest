'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PythonModule = require('../src/modules/python');
const TlsSecurityModule = require('../src/modules/tls-security');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.resolve(__dirname, '..');

async function scanPy(Mod, filename, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p2-1f-'));
  try {
    fs.writeFileSync(path.join(dir, filename), content, 'utf8');
    const res = new TestResult(filename);
    await new Mod().run(res, new GateTestConfig(dir));
    return (res.checks || []).filter((c) => !c.passed).map((c) => ruleIdentity(c));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1f Wave 6 — Python & TLS FP fixes (Doctrine #3 control pairs)', () => {
  it('tls-security:py-unverified-context stays quiet inside assigned docstrings and string literals', async () => {
    const clean = [
      'DESCRIPTION = """',
      'The Python function ssl._create_unverified_context() disables verification.',
      '"""',
      'SAMPLES = ("ctx = ssl._create_unverified_context()", "requests.get(u, verify=False)")',
    ].join('\n');
    const hits = await scanPy(TlsSecurityModule, 'rules.py', clean);
    assert.ok(!hits.includes('tls-security:py-unverified-context'), `unexpected hit: ${hits.join(', ')}`);
    assert.ok(!hits.includes('tls-security:py-verify-false'), `unexpected hit: ${hits.join(', ')}`);
  });

  it('CONTROL: tls-security:py-unverified-context still fires on real ssl._create_unverified_context() calls', async () => {
    const bad = 'import ssl\nctx = ssl._create_unverified_context()\n';
    const hits = await scanPy(TlsSecurityModule, 'client.py', bad);
    assert.ok(hits.includes('tls-security:py-unverified-context'), 'real unverified context call must still fire');
  });

  it('python:mutable-default stays quiet on nested FastAPI Body(default={}) and Pydantic Field(default=[])', async () => {
    const clean = [
      'def commit(draft_id: str, body: dict = Body(default={})):',
      '    return draft_id, body',
      'def items(tags: list = Field(default=[])):',
      '    return tags',
    ].join('\n');
    const hits = await scanPy(PythonModule, 'api.py', clean);
    assert.ok(!hits.includes('python:mutable-default'), `unexpected hit: ${hits.join(', ')}`);
  });

  it('CONTROL: python:mutable-default still fires on depth-0 mutable parameter defaults', async () => {
    const bad = 'def add_item(x, bucket=[]):\n    bucket.append(x)\n    return bucket\n';
    const hits = await scanPy(PythonModule, 'util.py', bad);
    assert.ok(hits.includes('python:mutable-default'), 'real mutable default must still fire');
  });

  it('python:shell-injection stays quiet on unittest.mock.call, non-alias receivers, and shlex.quote-only concat or %-tuple', async () => {
    const clean = [
      'from unittest.mock import call',
      'import shlex, subprocess, subprocess as sp',
      'expected = [call(f"true {arg}", shell=True)]',
      'def list_dir(a, b, mock):',
      '    mock.run(f"ls {a}", shell=True)',
      '    subprocess.run("ls " + shlex.quote(a), shell=True)',
      '    sp.run("ls " + shlex.quote(a), shell=True)',
      '    return subprocess.run("ls %s %s" % (shlex.quote(a), shlex.quote(b)), shell=True)',
    ].join('\n');
    const hits = await scanPy(PythonModule, 'safe.py', clean);
    assert.ok(!hits.includes('python:shell-injection'), `unexpected hit: ${hits.join(', ')}`);
  });

  it('CONTROL: python:shell-injection still fires on unquoted subprocess/os.system/os.popen %-tuples and aliased subprocess', async () => {
    const cases = [
      [
        'import subprocess, shlex',
        'def run_cmd(user, extra):',
        '    return subprocess.run("ls " + shlex.quote(user) + " " + extra, shell=True)',
      ].join('\n'),
      [
        'import subprocess, shlex',
        'def run_tuple(a, user_input):',
        '    return subprocess.run("ls %s %s" % (shlex.quote(a), user_input), shell=True)',
      ].join('\n'),
      [
        'import os, shlex',
        'def grep_file(pat, filename):',
        '    return os.system("grep %s %s" % (shlex.quote(pat), filename))',
      ].join('\n'),
      [
        'import os, shlex',
        'def cat_file(a, evil):',
        '    return os.popen("cat %s %s" % (shlex.quote(a), evil))',
      ].join('\n'),
      [
        'import subprocess as sp',
        'def run_alias(user):',
        '    return sp.run(f"ls {user}", shell=True)',
      ].join('\n'),
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const hits = await scanPy(PythonModule, `vuln_${i}.py`, cases[i]);
      assert.ok(hits.includes('python:shell-injection'), `case ${i} must fire python:shell-injection`);
    }
  });
});

describe('P2.1f Wave 6 — real-world OSS standing proof', () => {
  it('promotes python:shell-injection, python:bare-except, and python:mutable-default with disjoint OSS repos', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/verdicts/real-world-oss-2026-12-05-wave6.json'), 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/proofs/p2-1f-real-world-oss-2026-12-05.json'), 'utf8'));
    const standing = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8'));
    const mirror = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/rule-standing.json'), 'utf8'));

    assert.deepEqual(standing, mirror, 'lib/rule-standing.json mirror must match website/app/data/rule-standing.json');

    const norm = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    const excluded = new Set();
    for (const rel of ['reliability-corpus/holdout/list.json', 'reliability-corpus/real-world.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const r of (doc.repos || doc)) excluded.add(norm(r.url || r.repo || r.fullName || r));
    }
    for (const rel of ['docs/proofs/p2-1-real-world-oss-2026-12-03.json', 'docs/proofs/p2-1b-real-world-oss-2026-12-04.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const r of (doc.repositories || [])) excluded.add(norm(r.url || r.repo || r.fullName));
    }

    assert.ok(proofDoc.repositories.length >= 140, 'Wave 6 must span >=140 fresh public Python OSS repos');
    for (const r of proofDoc.repositories) {
      const slug = norm(r.url || r.repo);
      assert.ok(!excluded.has(slug), `Wave 6 repo overlaps prior corpus: ${slug}`);
      assert.ok(!slug.startsWith('ccantynz/') && !slug.startsWith('crclabs-hq/'), `builder-owned repo forbidden: ${slug}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${slug}`);
    }

    const perRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      if (v.verdict === 'false-positive') continue;
      const k = `${v.rule}|${v.repo}`;
      perRuleRepo.set(k, (perRuleRepo.get(k) || 0) + 1);
    }
    for (const [k, n] of perRuleRepo) {
      assert.ok(n <= 5, `MAX_PER_REPO violated for ${k}: ${n}`);
    }

    for (const ruleId of ['python:shell-injection', 'python:bare-except', 'python:mutable-default']) {
      const entry = standing.rules.find((r) => r.ruleId === ruleId);
      assert.ok(entry, `${ruleId} must appear in rule-standing.json`);
      assert.equal(entry.standing, 'proven', `${ruleId} must reach proven standing`);
      assert.ok(entry.lowerBound >= 0.95, `${ruleId} lowerBound must be >= 0.95 (got ${entry.lowerBound})`);
    }
    const tlsEntry = standing.rules.find((r) => r.ruleId === 'tls-security:py-unverified-context');
    assert.ok(tlsEntry && tlsEntry.tp >= 65 && tlsEntry.fp === 0, 'tls-security:py-unverified-context must accumulate >=65 clean TPs');
  });
});
