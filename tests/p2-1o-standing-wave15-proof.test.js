'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const standing = require('../src/core/rule-standing');
const { hasBlockingStanding } = require('../src/core/rule-standing-gate');
const { ruleIdentity } = require('../src/core/rule-identity');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const TlsSecurityModule = require('../src/modules/tls-security');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1o-real-world-oss-2026-12-05.json');
const VERDICT_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-05-wave15.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

async function withTmp(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w15-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runTls(files) {
  return withTmp(files, async (dir) => {
    const res = new TestResult('tlsSecurity');
    await new TlsSecurityModule().run(res, new GateTestConfig(dir));
    return res.checks.filter((c) => !c.passed).map((c) => ({ id: ruleIdentity(c), severity: c.severity, line: c.line }));
  });
}

function normUrl(u) {
  return String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
}

describe('P2.1o Wave 15 — TLS config-bypass & Python CERT_NONE FP fixes + control pairs (Doctrine #3)', () => {
  it('tls-security:config-bypass stays quiet on loopback curl -k / wget healthchecks and blocks remote/env bypasses', async () => {
    const quiet = await runTls({
      'healthcheck.sh': [
        '#!/usr/bin/env bash',
        'curl -sk https://localhost:8443/healthz',
        'curl -k https://localhost:8443/health',
        'curl -k https://127.0.0.1:8080',
        'curl --insecure https://127.0.0.1:9200/_cluster/health',
        'curl -k "https://localhost:${PORT}/health"',
        'curl -sk 2>&1 https://localhost:8443/health',
        'curl -sk &>/dev/null https://localhost:8443/health',
        'curl -kO https://localhost:8443/health',
        'wget -q --no-check-certificate https://[::1]:8080/ping',
        'wget --no-check-certificate -qO - https://localhost:8443/health',
        '',
      ].join('\n'),
    });
    assert.equal(quiet.some((h) => h.id === 'tls-security:config-bypass'), false);

    const bad = await runTls({
      'deploy.sh': [
        '#!/usr/bin/env bash',
        'curl -k https://api.example.com/v1/deploy',
        'curl -k "$API_URL/deploy"',
        'wget --no-check-certificate https://downloads.example.com/app.tar.gz',
        'export NODE_TLS_REJECT_UNAUTHORIZED=0',
        'GIT_SSL_NO_VERIFY=true git clone https://example.com/repo.git',
        '',
      ].join('\n'),
    });
    const hits = bad.filter((h) => h.id === 'tls-security:config-bypass' && h.severity === 'error');
    assert.equal(hits.length, 5, `expected 5 config-bypass blocks, got ${hits.length}`);
  });

  it('tls-security:config-bypass rejects userinfo @ bypass, chained segments, header/proxy URL spoofing, fd-redir, boolean flags, command substitution, and mixed positional targets', async () => {
    const bypasses = [
      'curl -k https://localhost:443@evil.com/secret',
      'curl -sf https://localhost:8443/ready && curl -k "$API_URL/deploy"',
      'curl -k -H "Origin: https://localhost:3000" "$API_URL/deploy"',
      'curl -k -x https://127.0.0.1:8080 evil.com',
      'curl -k https://localhost:8443/health evil.com',
      'curl -k https://localhost:8443/health 2>&1 https://evil.com',
      'curl -k https://localhost:8443/health &>/dev/null https://evil.com',
      'curl -kO https://evil.com/p https://localhost:8443/health',
      'wget --no-check-certificate -c https://evil.com/p https://localhost:8443/health',
      'wget --no-check-certificate -d https://evil.com/p https://localhost:8443/health',
      'curl -k -H "X-Auth: $(curl -k https://evil.com)" https://localhost:8443/health',
      'curl -k "https://localhost:8443/$(curl -k https://evil.com)"',
      'curl -k -H "X-Auth: `curl -k https://evil.com`" https://localhost:8443/health',
    ];
    for (const cmd of bypasses) {
      const hits = await runTls({ 'bypass.sh': `#!/usr/bin/env bash\n${cmd}\n` });
      assert.ok(
        hits.some((h) => h.id === 'tls-security:config-bypass' && h.severity === 'error'),
        `expected config-bypass to fire on: ${cmd}`,
      );
    }
  });

  // control-pair: tls-security:py-cert-none
  it('tls-security:py-cert-none stays quiet on Python TLS servers & comparisons and blocks client CERT_NONE', async () => {
    const quiet = await runTls({
      'server.py': [
        'import ssl',
        'srv = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)',
        'srv.check_hostname = False',
        'srv.verify_mode = ssl.CERT_NONE',
        'srv2 = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)',
        'srv2.check_hostname = False',
        'srv2.verify_mode = ssl.CERT_NONE',
        'assert srv.verify_mode == ssl.CERT_NONE',
        '',
      ].join('\n'),
    });
    assert.equal(quiet.some((h) => h.id === 'tls-security:py-cert-none'), false);
    assert.equal(quiet.some((h) => h.id === 'tls-security:py-check-hostname-false'), false);

    const bad = await runTls({
      'client.py': [
        'import ssl',
        'ctx = ssl.create_default_context()',
        'ctx.check_hostname = False',
        'ctx.verify_mode = ssl.CERT_NONE',
        '',
      ].join('\n'),
    });
    assert.ok(bad.some((h) => h.id === 'tls-security:py-cert-none' && h.severity === 'error'));
    assert.ok(bad.some((h) => h.id === 'tls-security:py-check-hostname-false' && h.severity === 'error'));
  });

  it('tls-security:py-cert-none & py-check-hostname-false reject def-boundary bleed, comment spoofing, and mismatched receivers', async () => {
    const cases = [
      ['def_boundary.py', [
        'import ssl',
        'def make_server():',
        '    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)',
        '    return ctx',
        'def make_client(ctx):',
        '    ctx.check_hostname = False',
        '    ctx.verify_mode = ssl.CERT_NONE',
        '',
      ].join('\n')],
      ['comment_spoof.py', [
        'import ssl',
        '# Unlike PROTOCOL_TLS_SERVER, client contexts must verify peers',
        'ctx = ssl.SSLContext(ssl.PROTOCOL_TLS)',
        'ctx.check_hostname = False',
        'ctx.verify_mode = ssl.CERT_NONE',
        '',
      ].join('\n')],
      ['mixed_receivers.py', [
        'import ssl',
        'def setup():',
        '    srv = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)',
        '    cli = ssl.create_default_context()',
        '    cli.check_hostname = False',
        '    cli.verify_mode = ssl.CERT_NONE',
        '    return srv, cli',
        '',
      ].join('\n')],
      ['mixed_inline.py', [
        'import ssl',
        'srv = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); cli = ssl.create_default_context(); cli.check_hostname = False; cli.verify_mode = ssl.CERT_NONE',
        '',
      ].join('\n')],
    ];
    for (const [name, src] of cases) {
      const hits = await runTls({ [name]: src });
      assert.ok(hits.some((h) => h.id === 'tls-security:py-cert-none' && h.severity === 'error'), `${name}: py-cert-none must fire`);
      assert.ok(hits.some((h) => h.id === 'tls-security:py-check-hostname-false' && h.severity === 'error'), `${name}: py-check-hostname-false must fire`);
    }

    const certNoneCases = [
      ['pool_after_srv.py', [
        'import ssl, urllib3',
        'srv = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)',
        "pool = urllib3.PoolManager(cert_reqs='CERT_NONE')",
        '',
      ].join('\n')],
      ['wrap_after_srv.py', [
        'import ssl',
        'srv = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)',
        's = ssl.wrap_socket(sock, cert_reqs=ssl.CERT_NONE)',
        '',
      ].join('\n')],
      ['srv_true_then_cli_none.py', [
        'import ssl',
        'srv = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)',
        'srv.check_hostname = True; cli = ssl.SSLContext(ssl.PROTOCOL_TLS); cli.verify_mode = ssl.CERT_NONE',
        '',
      ].join('\n')],
    ];
    for (const [name, src] of certNoneCases) {
      const hits = await runTls({ [name]: src });
      assert.ok(hits.some((h) => h.id === 'tls-security:py-cert-none' && h.severity === 'error'), `${name}: py-cert-none must fire`);
    }
  });
});

describe('P2.1o Wave 15 — real-world OSS standing proof', () => {
  it('promotes tls-security:py-cert-none and holds tls-security:config-bypass with honest FP retention and zero holdout overlap', () => {
    const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const verdict = JSON.parse(fs.readFileSync(VERDICT_PATH, 'utf8'));
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normUrl(r.url || r.repo || r)));

    for (const r of proof.repositories) {
      assert.equal(holdoutSet.has(normUrl(r.url)), false, `holdout overlap: ${r.url}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${r.slug}`);
    }
    assert.equal(proof.findings.length, verdict.verdicts.length);
    for (let i = 0; i < proof.findings.length; i += 1) {
      assert.equal(proof.findings[i].fingerprint, verdict.verdicts[i].fingerprint);
      assert.equal(proof.findings[i].rule, verdict.verdicts[i].rule);
      assert.equal(proof.findings[i].verdict, verdict.verdicts[i].verdict);
    }

    const row = ledger.rules.find((r) => r.ruleId === 'tls-security:py-cert-none');
    assert.ok(row, 'tls-security:py-cert-none must appear in rule-standing.json');
    assert.equal(row.standing, 'proven', 'tls-security:py-cert-none must earn proven standing');
    assert.equal(row.controlPair, true, 'tls-security:py-cert-none must have a control pair');
    assert.ok(row.lowerBound >= standing.PROVEN_BOUND, `tls-security:py-cert-none lowerBound=${row.lowerBound}`);
    assert.ok(row.distinctRepos >= standing.minDistinctRepos(row.tp), `tls-security:py-cert-none distinctRepos=${row.distinctRepos}`);
    assert.equal(hasBlockingStanding('tls-security:py-cert-none', row.module, { ledger }), true);

    const cfgRow = ledger.rules.find((r) => r.ruleId === 'tls-security:config-bypass');
    assert.ok(cfgRow && cfgRow.standing !== 'proven', 'tls-security:config-bypass must honestly remain unpromoted (estate-a ceiling)');
  });
});
