'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TlsSecurityModule = require('../src/modules/tls-security');
const { auditEdgeProxy } = require('../src/core/edge-proxy-posture');
const { auditHostConfigs } = require('../src/core/ssh-host-auditor');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.join(__dirname, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const PROMOTED = ['tls-security:deprecated-tls-protocol', 'tls-security:js-strict-ssl', 'tls-security:ssh-weak-crypto'];
const normSlug = (s) => String(s || '').trim().toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');

async function scanTlsFiles(files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w44-tls-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    const checks = [];
    await new TlsSecurityModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: tmp });
    return checks.filter((c) => c.passed === false).map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

describe('P2.1ar Wave 44 — TLS protocol, strict-SSL & SSH crypto standing promotion + real-world FP fixes', () => {
  it('promotes deprecated-tls-protocol, js-strict-ssl, and ssh-weak-crypto to proven with synced ledgers', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${ruleId} standing bar failed`);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), negative controls, and pinned 40-hex SHAs', () => {
    const verdictsDoc = readJson('reliability-corpus/verdicts/p2-1ar-real-world-oss-2026-12-05.json');
    const proofDoc = readJson('docs/proofs/p2-1ar-real-world-oss-2026-12-05.json');
    const holdoutSet = new Set((readJson('reliability-corpus/holdout/list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus/real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, PROMOTED);
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded for ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    assert.ok(proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    const repoMap = new Map(proofDoc.repositories.map((r) => [normSlug(r.slug || r.url), r]));
    for (const r of proofDoc.repositories) assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `invalid repo ${r.slug}`);
    for (const nc of proofDoc.negativeControls.repos) {
      const pinned = repoMap.get(normSlug(nc));
      assert.ok(pinned && /^[0-9a-f]{40}$/.test(pinned.sha) && !holdoutSet.has(normSlug(nc)) && !rwSet.has(normSlug(nc)), `unpinned negative control ${nc}`);
    }
  });

  // control-pair: tls-security:js-strict-ssl
  it('control pair for tls-security:js-strict-ssl + JS opt-out (&& / || duality) and test-setup FP fixes', async () => {
    const hits = await scanTlsFiles({
      'src/safe.js': 'const opts = {};\nif (dwjson["self-signed"] || process.env.SFCC_ALLOW_SELF_SIGNED) opts.strictSSL = false;\nif (isProd && opts.insecure) opts.strictSSL = false;\nif (opts.strictSSL || isHttps) { ok(); } else { opts.strictSSL = false; }\nconst x = args?.insecure ? (isNode ? { strictSSL: false } : { insecure: true }) : { strictSSL: true };\nif (proxy["skip-cert-verify"]) parsed.tls.insecure = true;\n',
      'jest.setup.node.js': 'new ResourceLoader({ strictSSL: false });\n',
      'src/vuln.js': 'request.get({ url, strictSSL: false });\nif (opts.strictSSL) req.strictSSL = false;\nif (isProd || opts.insecure) req.strictSSL = false;\nif (opts.strictSSL && isHttps) { ok(); } else { req.strictSSL = false; }\n',
    });
    assert.deepEqual(hits.filter((h) => h.severity === 'error').map((h) => `${h.file}:${h.line}:${h.ruleId}`), [1, 2, 3, 4].map((ln) => `src/vuln.js:${ln}:tls-security:js-strict-ssl`));
    assert.equal(hits.find((h) => h.file === 'jest.setup.node.js').severity, 'warning');
  });

  // control-pair: tls-security:deprecated-tls-protocol
  it('control pair for tls-security:deprecated-tls-protocol', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w44-edge-'));
    try {
      fs.writeFileSync(path.join(tmp, 'safe.nginx.conf'), 'ssl_protocols TLSv1.2 TLSv1.3;\n');
      assert.deepEqual(auditEdgeProxy(tmp).findings.filter((f) => f.ruleId === 'tls-security:deprecated-tls-protocol'), []);
      fs.writeFileSync(path.join(tmp, 'vuln.nginx.conf'), 'ssl_protocols TLSv1 TLSv1.1 TLSv1.2;\n');
      assert.equal(auditEdgeProxy(tmp).findings.filter((f) => f.ruleId === 'tls-security:deprecated-tls-protocol').length, 1);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  // control-pair: tls-security:ssh-weak-crypto
  it('control pair for tls-security:ssh-weak-crypto', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w44-ssh-'));
    try {
      fs.writeFileSync(path.join(tmp, 'sshd_config'), 'Ciphers chacha20-poly1305@openssh.com,aes256-gcm@openssh.com\nMACs hmac-sha2-512-etm@openssh.com\n');
      assert.deepEqual(auditHostConfigs(tmp).findings.filter((f) => f.rule === 'tls-security:ssh-weak-crypto'), []);
      fs.writeFileSync(path.join(tmp, 'sshd_config'), 'Ciphers aes128-cbc,3des-cbc\nMACs hmac-sha1\n');
      assert.equal(auditHostConfigs(tmp).findings.filter((f) => f.rule === 'tls-security:ssh-weak-crypto').length, 2);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('Python py-check-hostname-false honors server contexts, opt-out branches, cert probes, and SSLContext subclasses while flagging bypasses', async () => {
    const hits = await scanTlsFiles({
      'src/safe.py': 'import ssl\nctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)\nctx.check_hostname = False\nsrv = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)\nsrv.check_hostname = False\ndef f(verify_hostname, cfg, smtp, ssl_type, server_hostname, allow_self_signed):\n    if not verify_hostname:\n        c.check_hostname = False\n    if not cfg.validate_certificate:\n        c.check_hostname = False\n    if smtp["verify_certificate"] is False:\n        c.check_hostname = False\n    if ssl_type == SSLType.SELF_SIGNED:\n        c.check_hostname = False\n    if allow_self_signed:\n        c.check_hostname = False\n    if server_hostname is None:\n        c.check_hostname = False\ndef probe(host):\n    p = ssl.create_default_context()\n    p.check_hostname = False\n    return inspect_peer(p, host).getpeercert(True)\nclass CustomSSLContext(ssl.SSLContext):\n    def __init__(self):\n        self.check_hostname = False\n',
      'src/vuln.py': 'import ssl, urllib.request\nctx = ssl.create_default_context()\nctx.check_hostname = False\ncontexts[0].check_hostname = False\nself.ctxs["api"].check_hostname = False\nssl.create_default_context().check_hostname = False\ndef neg(allow_self_signed, disable_ssl, skip_cert_verify, ignore_ssl):\n    if not allow_self_signed:\n        ctx.check_hostname = False\n    if not disable_ssl:\n        ctx.check_hostname = False\n    if not skip_cert_verify:\n        ctx.check_hostname = False\n    if not ignore_ssl:\n        ctx.check_hostname = False\nclass HttpClientContext:\n    def __init__(self):\n        self.check_hostname = False\ndef client_wrap(s):\n    c = ssl.create_default_context()\n    c.check_hostname = False\n    return c.wrap_socket(s).getpeercert()\ndef client_app(conn):\n    import asyncio, http.client, grpc, redis, pymongo, paramiko\n    c = ssl.create_default_context()\n    c.check_hostname = False\n    return conn.getpeercert()\n',
    });
    assert.deepEqual(hits.map((h) => `${h.file}:${h.line}:${h.ruleId}`), [3, 4, 5, 6, 9, 11, 13, 15, 18, 21, 26].map((ln) => `src/vuln.py:${ln}:tls-security:py-check-hostname-false`));
    for (const client of ['asyncio', 'http.client', 'grpc', 'redis', 'pymongo', 'paramiko']) {
      const ch = await scanTlsFiles({ 'src/c.py': `import ssl, ${client}\ndef f(conn):\n    c = ssl.create_default_context()\n    c.check_hostname = False\n    return conn.getpeercert()\n` });
      assert.equal(ch.length, 1, `expected ${client} + getpeercert() to fire`);
    }
  });

  it('Python opt-out branch regexes stay linear on adversarial long identifiers (no O(N^3) ReDoS)', async () => {
    const t0 = performance.now();
    const hits = await scanTlsFiles({
      'src/long_repeat.py': `import ssl\nif ${'insecure_'.repeat(400)} == True:\n    ctx.check_hostname = False\n`,
      'src/long_tail.py': `import ssl\nif insecure${'a'.repeat(8000)} == True:\n    ctx.check_hostname = False\n`,
      'src/long_repeat_2x.py': `import ssl\nif ${'insecure_'.repeat(800)} == True:\n    ctx.check_hostname = False\n`,
    });
    const elapsedMs = performance.now() - t0;
    assert.deepEqual(hits, [], 'positive insecure opt-out branches should stay quiet');
    assert.ok(elapsedMs < 10000, `expected linear scan, took ${elapsedMs.toFixed(1)} ms`);
  });
});
