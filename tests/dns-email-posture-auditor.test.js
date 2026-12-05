'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { auditDnsPosture, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/dns-email-posture-auditor');

const CLI = path.resolve(__dirname, '../bin/gatetest-dns-audit.js');
const ALL_RULES = ['security:dns-dmarc-weak-or-missing', 'security:dns-spf-permissive-or-overflow', 'tls-security:dns-caa-missing', 'security:dns-dangling-cname-target', 'security:dns-private-ip-leak'];

const VULN_ZONE = [
  '$ORIGIN acme.example.', '$TTL 3600',
  '@ IN SOA ns1.acme.example. hostmaster.acme.example. (',
  '  2026112801 3600 900 604800 300 )',
  '@ IN MX 10 mail.acme.example.', '@ IN A 10.24.5.12',
  '@ IN TXT "v=spf1 include:_spf.acme.example +all"',
  'blog IN CNAME old-blog.github.io.', 'shop IN CNAME stale-shop.s3-website-us-east-1.amazonaws.com.',
].join('\n');

const HARDENED_ZONE = [
  '$ORIGIN example.net.', '$TTL 3600', '@ IN MX 10 mail.example.net.', '@ IN A 203.0.113.10',
  'www IN CNAME edge.example.net.', '@ IN CAA 0 issue "letsencrypt.org"',
  '@ IN TXT "v=spf1 include:_spf.example.net -all"',
  '_dmarc IN TXT "v=DMARC1; p=reject; pct=100; rua=mailto:sec@example.net"',
].join('\n');

const ADVISORY_ZONE = [
  '$ORIGIN advisory.example.', '@ IN A 203.0.113.25', '@ IN MX 10 mail.advisory.example.',
  '@ IN CAA 0 issue "letsencrypt.org"', '@ IN TXT "v=spf1 include:_spf.advisory.example -all"',
  '_dmarc IN TXT "v=DMARC1; p=quarantine; pct=50"',
].join('\n');

const VULN_JSON = {
  zone: 'snap.example',
  records: [
    { name: '@', type: 'MX', value: '10 mail.snap.example.', line: 2 },
    { name: '@', type: 'A', value: '172.16.4.5', line: 3 },
    { name: 'app', type: 'CNAME', value: 'abandoned.azurewebsites.net.', line: 4 },
    { name: '@', type: 'TXT', value: 'v=spf1 include:a.ex include:b.ex include:c.ex include:d.ex include:e.ex include:f.ex include:g.ex include:h.ex include:i.ex a mx -all', line: 5 },
    { name: '_dmarc', type: 'TXT', value: 'v=DMARC1; p=none; rua=mailto:sec@snap.example', line: 6 },
  ],
};

const HARDENED_JSON = {
  zone: 'clean.example.net',
  records: [
    { name: '@', type: 'MX', value: '10 mail.clean.example.net.' }, { name: '@', type: 'A', value: '198.51.100.42' },
    { name: 'cdn', type: 'CNAME', value: 'edge.clean.example.net.' }, { name: '@', type: 'CAA', value: '0 issue "letsencrypt.org"' },
    { name: '@', type: 'TXT', value: 'v=spf1 include:_spf.example.net -all' },
    { name: '_dmarc', type: 'TXT', value: 'v=DMARC1; p=reject; pct=100; rua=mailto:sec@example.net' },
  ],
};

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dns-audit-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('offline DNS & email posture auditor', () => {
  it('control pair (BIND): flags all 5 rules on vulnerable zone and passes hardened zone cleanly', () => {
    withTempDir((dir) => {
      const badFile = path.join(dir, 'acme.zone'), goodFile = path.join(dir, 'example.net.zone');
      fs.writeFileSync(badFile, VULN_ZONE, 'utf8'); fs.writeFileSync(goodFile, HARDENED_ZONE, 'utf8');
      const bad = auditDnsPosture(badFile), good = auditDnsPosture(goodFile);
      assert.equal(bad.status, 'BLOCKED');
      const rules = new Set(bad.findings.map((f) => f.rule));
      for (const expected of ALL_RULES) assert.ok(rules.has(expected), `expected ${expected}`);
      assert.equal(good.status, 'PASSED');
      assert.deepEqual(good.findings, []);
    });
  });

  it('control pair (JSON snapshot): detects SPF lookup overflow + p=none + takeover + RFC1918, passes clean snapshot', () => {
    withTempDir((dir) => {
      const badJson = path.join(dir, 'prod-dns.json'), goodJson = path.join(dir, 'clean-zone.json');
      fs.writeFileSync(badJson, JSON.stringify(VULN_JSON), 'utf8'); fs.writeFileSync(goodJson, JSON.stringify(HARDENED_JSON), 'utf8');
      const bad = auditDnsPosture(badJson), good = auditDnsPosture(goodJson);
      assert.equal(bad.status, 'BLOCKED');
      const rules = new Set(bad.findings.map((f) => f.rule));
      for (const expected of ALL_RULES) assert.ok(rules.has(expected), `expected ${expected}`);
      assert.equal(good.status, 'PASSED');
      assert.deepEqual(good.findings, []);
    });
  });

  it('honesty: empty directory or excluded node_modules returns NOT CHECKED', () => {
    withTempDir((dir) => {
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'ignored.zone'), VULN_ZONE, 'utf8');
      const report = auditDnsPosture(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.summary.filesAudited, 0);
      assert.equal(report.summary.zonesAudited, 0);
    });
  });

  it('CLI smoke test: json/md/sarif, --strict exit codes, and Ed25519 DSSE signing + tamper rejection', () => {
    withTempDir((dir) => {
      const advFile = path.join(dir, 'advisory.zone'), keyFile = path.join(dir, 'ed25519.pem'), outSarif = path.join(dir, 'out', 'dns.sarif.json');
      fs.writeFileSync(advFile, ADVISORY_ZONE, 'utf8');
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
      fs.writeFileSync(keyFile, privateKey, 'utf8');

      const jsonRun = spawnSync(process.execPath, [CLI, '--target', advFile, '--format', 'json', '--sign-key', keyFile], { encoding: 'utf8' });
      assert.equal(jsonRun.status, 0, jsonRun.stderr);
      const parsed = JSON.parse(jsonRun.stdout);
      assert.equal(parsed.status, 'ADVISORY');
      assert.equal(verifyDsse(parsed.dsse, publicKey).ok, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
      assert.equal(spawnSync(process.execPath, [CLI, '--target', advFile, '--strict'], { encoding: 'utf8' }).status, 1);

      const mdOut = execFileSync(process.execPath, [CLI, '--target', advFile, '--format', 'md'], { encoding: 'utf8' });
      assert.match(mdOut, /# GateTest Offline DNS & Email Posture Report/);
      assert.match(formatMarkdown(parsed), /security:dns-dmarc-weak-or-missing/);

      execFileSync(process.execPath, [CLI, '--target', advFile, '--format', 'sarif', '--out', outSarif], { encoding: 'utf8' });
      const sarif = JSON.parse(fs.readFileSync(outSarif, 'utf8'));
      assert.equal(sarif.version, '2.1.0');
      assert.ok(sarif.runs[0].results.length >= 2);
      assert.equal(formatSarif(parsed).version, '2.1.0');
      assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).ok, true);
    });
  });
});
