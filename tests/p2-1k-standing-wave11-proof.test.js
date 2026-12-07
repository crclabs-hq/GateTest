'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TlsSecurityModule = require('../src/modules/tls-security');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.resolve(__dirname, '..');

async function scanPy(filename, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p2-1k-'));
  try {
    fs.writeFileSync(path.join(dir, filename), content, 'utf8');
    const res = new TestResult('tlsSecurity');
    await new TlsSecurityModule().run(res, new GateTestConfig(dir));
    return (res.checks || []).filter((c) => !c.passed).map((c) => ruleIdentity(c));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1k Wave 11 — Python TLS verify=False & docstring masking control pairs (Doctrine #3)', () => {
  // control-pair: tls-security:py-verify-false
  it('tls-security:py-verify-false stays quiet on def signatures, non-HTTP calls, mock assertions, and docstrings', async () => {
    const clean = [
      'DOC = """Example: requests.get(url, verify=False) and ssl._create_unverified_context()"""',
      'def load_session_info(self, filepath, verify=False):',
      '    return filepath',
      'async def interactive_login(self, verify=False):',
      '    return True',
      'scanner = HARTScanner(intensity="medium", timeout=10, verify=False)',
      'session.request.assert_called_with("get", "https://example.com", verify=False)',
    ].join('\n');
    const hits = await scanPy('clean.py', clean);
    assert.ok(!hits.includes('tls-security:py-verify-false'), `unexpected py-verify-false hit: ${hits.join(', ')}`);
    assert.ok(!hits.includes('tls-security:py-unverified-context'), `unexpected py-unverified-context hit: ${hits.join(', ')}`);
  });

  it('CONTROL: tls-security:py-verify-false still blocks on requests/httpx/aiohttp verify=False & ssl=False', async () => {
    const bad = [
      'import requests, httpx, aiohttp',
      'r = requests.get("https://api.example.com", timeout=5, verify=False)',
      'c = httpx.Client(verify=False)',
      'conn = aiohttp.TCPConnector(ssl=False)',
    ].join('\n');
    const hits = await scanPy('client.py', bad);
    assert.equal(hits.filter((h) => h === 'tls-security:py-verify-false').length, 3, 'all 3 HTTP TLS bypasses must fire');
  });

  it('tls-security:py-verify-false stays quiet on non-HTTP verify=False directly below a safe requests.get call', async () => {
    const clean = [
      'import requests',
      'resp = requests.get("https://example.com")',
      'scanner = HARTScanner(intensity="medium", verify=False)',
    ].join('\n');
    const hits = await scanPy('adjacent.py', clean);
    assert.ok(!hits.includes('tls-security:py-verify-false'), `unexpected py-verify-false hit: ${hits.join(', ')}`);
  });

  it('CONTROL: tls-security:py-verify-false fires on 10-line requests.post, single-line def body, snake_case receivers, and httpx.stream', async () => {
    const bad = [
      'import requests, httpx',
      'resp = requests.post(',
      '    "https://api.example.com/v1/upload",',
      '    headers={"Authorization": "Bearer tok"},',
      '    params={"mode": "fast"},',
      '    json={"id": 1},',
      '    timeout=30,',
      '    allow_redirects=True,',
      '    stream=False,',
      '    proxies=None,',
      '    verify=False,',
      ')',
      'def fetch(url): return requests.get(url, verify=False)',
      'r2 = self.http_client.post(url, verify=False)',
      'with httpx.stream("GET", url, verify=False) as s:',
      '    pass',
    ].join('\n');
    const hits = await scanPy('multiline_and_callers.py', bad);
    assert.equal(hits.filter((h) => h === 'tls-security:py-verify-false').length, 4, `expected 4 py-verify-false hits, got: ${hits.join(', ')}`);
  });

  // Regression tests for cert_reqs='CERT_NONE' raw-offset anchoring
  it('tls-security:py-cert-none stays quiet when CERT_NONE only appears in a trailing comment beside CERT_REQUIRED', async () => {
    const clean = [
      'import urllib3',
      "pool = urllib3.PoolManager(cert_reqs='CERT_REQUIRED')  # never use cert_reqs='CERT_NONE'",
    ].join('\n');
    const hits = await scanPy('cert_reqs_clean.py', clean);
    assert.ok(!hits.includes('tls-security:py-cert-none'), `unexpected py-cert-none hit: ${hits.join(', ')}`);
  });

  it('CONTROL: tls-security:py-cert-none still fires on real cert_reqs=CERT_NONE', async () => {
    const bad = [
      'import urllib3',
      "pool = urllib3.PoolManager(cert_reqs='CERT_NONE')",
    ].join('\n');
    const hits = await scanPy('cert_reqs_bad.py', bad);
    assert.equal(hits.filter((h) => h === 'tls-security:py-cert-none').length, 1, 'real cert_reqs=CERT_NONE must fire');
  });
});

describe('P2.1k Wave 11 — real-world OSS standing proof', () => {
  it('promotes tls-security:py-verify-false and tls-security:py-unverified-context with disjoint public Python repos', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/verdicts/real-world-oss-2026-12-05-wave11.json'), 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/proofs/p2-1k-real-world-oss-2026-12-05.json'), 'utf8'));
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

    assert.ok(proofDoc.repositories.length >= 100, 'Wave 11 must span >=100 fresh public Python OSS repos');
    for (const r of proofDoc.repositories) {
      const slug = norm(r.url || r.repo);
      assert.ok(!excluded.has(slug), `Wave 11 repo overlaps prior corpus: ${slug}`);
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

    for (const ruleId of ['tls-security:py-verify-false', 'tls-security:py-unverified-context']) {
      const entry = standing.rules.find((r) => r.ruleId === ruleId);
      assert.ok(entry, `${ruleId} must appear in rule-standing.json`);
      assert.equal(entry.standing, 'proven', `${ruleId} must reach proven standing`);
      assert.ok(entry.lowerBound >= 0.95, `${ruleId} lowerBound must be >= 0.95 (got ${entry.lowerBound})`);
    }
  });
});
