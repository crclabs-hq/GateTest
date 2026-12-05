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

async function scanJs(filename, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p2-1h-'));
  try {
    fs.writeFileSync(path.join(dir, filename), content, 'utf8');
    const res = new TestResult('tlsSecurity');
    await new TlsSecurityModule().run(res, new GateTestConfig(dir));
    return (res.checks || []).filter((c) => !c.passed).map((c) => ruleIdentity(c));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1h Wave 8 — JS/TS TLS server-vs-client control pairs (Doctrine #3)', () => {
  // control-pair: tls-security:js-reject-unauthorized
  it('tls-security:js-reject-unauthorized stays quiet on Node TLS server options (createServer, requestCert, isServer: true)', async () => {
    const clean = [
      "const https = require('https');",
      "const tls = require('tls');",
      'const srv = https.createServer({ key, cert, rejectUnauthorized: false }, handler);',
      'const mtls = tls.createServer({ key, cert, requestCert: true, rejectUnauthorized: false });',
      'const sock = new tls.TLSSocket(raw, { isServer: true, requestCert: false, rejectUnauthorized: false });',
    ].join('\n');
    const hits = await scanJs('server.js', clean);
    assert.ok(!hits.includes('tls-security:js-reject-unauthorized'), `unexpected hit on server config: ${hits.join(', ')}`);
  });

  it('CONTROL: tls-security:js-reject-unauthorized still blocks on client HTTPS agents and outbound TLS options inside createServer handlers', async () => {
    const badClient = [
      "const https = require('https');",
      'const agent = new https.Agent({ rejectUnauthorized: false });',
      "https.get('https://api.example.com', { agent });",
    ].join('\n');
    const hitsClient = await scanJs('client.js', badClient);
    assert.ok(hitsClient.includes('tls-security:js-reject-unauthorized'), 'client rejectUnauthorized: false must still fire');

    const badInsideArrow = [
      "const https = require('https');",
      'https.createServer({ key, cert, rejectUnauthorized: false, requestCert: true }, (req, res) => {',
      '  const upstreamOpts = { rejectUnauthorized: false };',
      "  https.request('https://upstream.example.com', upstreamOpts);",
      '});',
    ].join('\n');
    const hitsArrow = await scanJs('handler-arrow.js', badInsideArrow);
    assert.ok(hitsArrow.includes('tls-security:js-reject-unauthorized'), 'client options inside createServer arrow handler must fire');

    const badInsideFn = [
      "const https = require('https');",
      'https.createServer(function (req, res) {',
      '  const upstreamOpts = { rejectUnauthorized: false };',
      '  return upstreamOpts;',
      '});',
    ].join('\n');
    const hitsFn = await scanJs('handler-fn.js', badInsideFn);
    assert.ok(hitsFn.includes('tls-security:js-reject-unauthorized'), 'client options inside createServer function handler must fire');
  });

  // control-pair: tls-security:py-cert-none
  it('tls-security:py-cert-none stays quiet when CERT_NONE appears only in a trailing Python comment', async () => {
    const clean = "import urllib3\nhttp = urllib3.PoolManager(cert_reqs='CERT_REQUIRED')  # never cert_reqs='CERT_NONE'\n";
    const hits = await scanJs('safe_pool.py', clean);
    assert.ok(!hits.includes('tls-security:py-cert-none'), `unexpected hit on trailing comment: ${hits.join(', ')}`);
  });

  it('CONTROL: tls-security:py-cert-none still fires on real cert_reqs="CERT_NONE" in code', async () => {
    const bad = "import urllib3\nhttp = urllib3.PoolManager(cert_reqs='CERT_NONE')\n";
    const hits = await scanJs('bad_pool.py', bad);
    assert.ok(hits.includes('tls-security:py-cert-none'), 'real cert_reqs=CERT_NONE must still fire');
  });
});

describe('P2.1h Wave 8 — real-world OSS standing proof', () => {
  it('promotes tls-security:js-reject-unauthorized with disjoint public JS/TS OSS repos and honest FP retention', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/verdicts/real-world-oss-2026-12-05-wave8.json'), 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/proofs/p2-1h-real-world-oss-2026-12-05.json'), 'utf8'));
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

    assert.ok(proofDoc.repositories.length >= 45, 'Wave 8 must span >=45 fresh public JS/TS OSS repos');
    for (const r of proofDoc.repositories) {
      const slug = norm(r.url || r.repo);
      assert.ok(!excluded.has(slug), `Wave 8 repo overlaps prior corpus: ${slug}`);
      assert.ok(!slug.startsWith('ccantynz/') && !slug.startsWith('crclabs-hq/'), `builder-owned repo forbidden: ${slug}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${slug}`);
    }

    const perRuleRepo = new Map();
    let fpCount = 0;
    for (const v of verdictsDoc.verdicts) {
      if (v.verdict === 'false-positive') { fpCount += 1; continue; }
      const k = `${v.rule}|${v.repo}`;
      perRuleRepo.set(k, (perRuleRepo.get(k) || 0) + 1);
    }
    for (const [k, n] of perRuleRepo) {
      assert.ok(n <= 5, `MAX_PER_REPO violated for ${k}: ${n}`);
    }
    assert.ok(fpCount >= 1, 'Wave 8 must honestly retain the cert-inspector FP (johncrisostomo/get-ssl-certificate)');

    const entry = standing.rules.find((r) => r.ruleId === 'tls-security:js-reject-unauthorized');
    assert.ok(entry, 'tls-security:js-reject-unauthorized must appear in rule-standing.json');
    assert.equal(entry.standing, 'proven', 'tls-security:js-reject-unauthorized must reach proven standing');
    assert.ok(entry.lowerBound >= 0.95, `lowerBound must be >= 0.95 (got ${entry.lowerBound})`);
  });
});
