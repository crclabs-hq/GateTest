'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { auditCiWorkflows } = require('../src/core/ci-workflow-posture');
const { auditEdgeProxy } = require('../src/core/edge-proxy-posture');
const { auditHostConfigs } = require('../src/core/ssh-host-auditor');
const { auditObservabilityPosture } = require('../src/core/observability-audit-posture');
const { auditFirewallPerimeter } = require('../src/core/firewall-perimeter-auditor');
const { auditDbGovernance } = require('../src/core/db-governance-auditor');
const { auditHostFiles } = require('../src/core/systemd-cron-auditor');
const { auditDrBackupEvidence } = require('../src/core/dr-backup-verifier');
const { auditTarget: auditJwtTarget } = require('../src/core/jwt-session-auditor');
const { auditObjectStoragePosture } = require('../src/core/object-storage-posture-auditor');

const REPO_ROOT = path.resolve(__dirname, '..');
const tmpDirs = [];
const mkTmp = (prefix = 'gt-w1c-') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
const plant = (files) => {
  const dir = mkTmp();
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
};
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('W1-C: 64 KB stdout JSON flushing & NOT CHECKED exit-code honesty', () => {
  it('bin/gatetest-ssdf-audit.js flushes >64 KB JSON completely without truncation', () => {
    const cli = path.join(REPO_ROOT, 'bin', 'gatetest-ssdf-audit.js');
    const res = spawnSync(process.execPath, [cli, '--dir', REPO_ROOT, '--json'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000 });
    assert.ok(res.stdout.length > 65536, `expected >64 KB stdout, got ${res.stdout.length}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(typeof parsed.verdict, 'string');
  });

  it('all 14 standalone target-style audit CLIs exit 2 (not 0) on NOT CHECKED empty dirs', () => {
    const empty = mkTmp('gt-empty-');
    const bins = [
      'gatetest-ssh-audit.js', 'gatetest-log-audit.js', 'gatetest-sso-audit.js', 'gatetest-signing-audit.js',
      'gatetest-data-policy.js', 'gatetest-runtime-audit.js', 'gatetest-registry-audit.js', 'gatetest-runner-audit.js',
      'gatetest-dns-audit.js', 'gatetest-iam-audit.js', 'gatetest-kms-audit.js', 'gatetest-jwt-audit.js',
      'gatetest-storage-audit.js', 'gatetest-fw-audit.js',
    ];
    for (const bin of bins) {
      const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', bin), '--target', empty, '--format', 'json'], { encoding: 'utf8', timeout: 15000 });
      assert.equal(r.status, 2, `${bin} exited ${r.status} on NOT CHECKED (stderr: ${r.stderr})`);
      assert.equal(JSON.parse(r.stdout).status, 'NOT CHECKED', `${bin} status mismatch`);
    }
  });
});

describe('W1-C: false-green jwt/storage honesty & tests/fixtures + demos exclusion', () => {
  it('jwt and storage return NOT CHECKED on unrelated JSON filenames with zero real tokens/buckets', () => {
    const dir = plant({
      'rules/cookie-httponly.json': JSON.stringify({ id: 'cookie-httponly', description: 'rule metadata' }),
      'rules/tls-reject-unauthorized.json': JSON.stringify({ id: 'tls-reject-unauthorized' }),
      'meta/storage-meta.json': JSON.stringify({ title: 'not a bucket' }),
    });
    const jwt = auditJwtTarget(dir);
    assert.equal(jwt.status, 'NOT CHECKED');
    assert.equal(jwt.summary.filesAudited, 0);
    const st = auditObjectStoragePosture(dir);
    assert.equal(st.status, 'NOT CHECKED');
    assert.equal(st.summary.filesAudited, 0);
  });

  it('skips tests/fixtures and demos on repo root walks, but still audits when targeted directly', () => {
    const dir = plant({
      'tests/fixtures/iac/open.tf': 'resource "aws_security_group" "open" {\n  ingress { from_port = 22\n to_port = 22\n protocol = "tcp"\n cidr_blocks = ["0.0.0.0/0"] }\n}\nresource "aws_s3_bucket" "pub" { bucket = "b"\n acl = "public-read" }\n',
      'demos/app/bad.service': '[Service]\nUser=root\nExecStart=/tmp/evil.sh\n',
    });
    assert.equal(auditFirewallPerimeter(dir).status, 'NOT CHECKED');
    assert.equal(auditObjectStoragePosture(dir).status, 'NOT CHECKED');
    assert.equal(auditHostFiles({ dir }).verdict, 'NOT CHECKED');
    // Targeting inside tests/fixtures directly MUST still inspect and block
    assert.equal(auditFirewallPerimeter(path.join(dir, 'tests/fixtures/iac')).status, 'BLOCKED');
    assert.equal(auditObjectStoragePosture(path.join(dir, 'tests/fixtures/iac')).status, 'BLOCKED');
  });
});

describe('W1-C: real infra/ and legacy Merjax workflow discovery (control pairs)', () => {
  it('ci discovers legacy workflow dir (quiet on pinned, blocks unpinned)', () => {
    const LEGACY_WF = '.gluecron/workflows/ci.yml'; // retired-ok: legacy CI workflow directory compatibility test
    const good = plant({ [LEGACY_WF]: 'permissions:\n  contents: read\non: [push]\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567\n' });
    const bad = plant({ [LEGACY_WF]: 'permissions:\n  contents: read\non: [push]\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@v4\n' });
    const g = auditCiWorkflows({ dir: good });
    assert.equal(g.verdict, 'PASSED');
    assert.equal(g.workflows[0].platform, 'gluecron'); // retired-ok: legacy CI workflow platform compatibility label
    assert.equal(auditCiWorkflows({ dir: bad }).verdict, 'BLOCKED');
  });

  it('proxy skips non-proxy infra .conf files (journald, needrestart) and audits real Caddyfile', () => {
    const dir = plant({
      'infra/journald/10-app.conf': '[Journal]\nStorage=persistent\nMaxRetentionSec=90day\n',
      'infra/needrestart/50-app.conf': '$nrconf{restart} = "a";\n',
      'infra/caddy/Caddyfile': 'app.invalid {\n  tls {\n    protocols tls1.2 tls1.3\n  }\n  header {\n    Strict-Transport-Security "max-age=31536000"\n    X-Content-Type-Options "nosniff"\n  }\n}\n',
    });
    const res = auditEdgeProxy(dir);
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.auditedFiles.map((f) => f.path), ['infra/caddy/Caddyfile']);
  });

  it('ssh discovers infra/ssh/*.conf & infra/sysctl/*.conf (control pair)', () => {
    const good = plant({ 'infra/ssh/10-app.conf': 'PasswordAuthentication no\nPermitRootLogin prohibit-password\n', 'infra/sysctl/99-harden.conf': 'kernel.randomize_va_space = 2\nnet.ipv4.tcp_syncookies = 1\n' });
    const bad = plant({ 'infra/ssh/10-app.conf': 'PermitRootLogin yes\n' });
    const g = auditHostConfigs(good);
    assert.equal(g.status, 'PASSED');
    assert.equal(g.files.length, 2);
    assert.equal(auditHostConfigs(bad).status, 'BLOCKED');
  });

  it('log discovers infra/auditd/*.rules & infra/journald/*.conf (control pair)', () => {
    const good = plant({ 'infra/auditd/app.rules': '-b 8192\n-w /etc/passwd -p wa -k identity\n', 'infra/journald/10-app.conf': '[Journal]\nStorage=persistent\nMaxRetentionSec=90day\n' });
    const bad = plant({ 'infra/auditd/app.rules': '-e 0\n', 'infra/journald/10-app.conf': '[Journal]\nStorage=volatile\nMaxRetentionSec=7day\n' });
    assert.equal(auditObservabilityPosture({ target: good }).status, 'PASSED');
    const b = auditObservabilityPosture({ target: bad });
    assert.equal(b.status, 'ADVISORY');
    assert.ok(b.findings.length >= 3);
  });

  it('firewall discovers infra/nftables/*.nft (control pair)', () => {
    const good = plant({ 'infra/nftables/egress.nft': 'table inet app {\n  chain output {\n    type filter hook output priority 0; policy accept;\n    ip daddr 127.0.0.53 udp dport 53 accept\n  }\n}\n' });
    const bad = plant({ 'infra/nftables/in.nft': 'table inet app {\n  chain input {\n    type filter hook input priority 0; policy accept;\n  }\n}\n' });
    const g = auditFirewallPerimeter(good);
    assert.equal(g.status, 'PASSED');
    assert.equal(g.summary.hostFirewalls, 1);
    assert.equal(auditFirewallPerimeter(bad).status, 'BLOCKED');
  });

  it('db discovers infra/postgres/pg_hba.conf & *.conf (control pair) and skips JSON Schema specs', () => {
    const good = plant({
      'infra/postgres/pg_hba.conf': 'local all postgres peer\nhost app app 127.0.0.1/32 scram-sha-256\n',
      'infra/postgres/10-app.conf': "listen_addresses = '127.0.0.1'\npassword_encryption = scram-sha-256\nssl = off\nlog_connections = on\n",
      'docs/spec.schema.json': JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' }),
    });
    const bad = plant({
      'infra/postgres/pg_hba.conf': 'host all all 0.0.0.0/0 trust\n',
      'infra/postgres/10-app.conf': "listen_addresses = '*'\nssl = off\n",
    });
    const g = auditDbGovernance({ dir: good });
    assert.equal(g.verdict, 'PASSED');
    assert.equal(g.inspectedFiles.length, 2);
    assert.equal(auditDbGovernance({ dir: bad }).verdict, 'BLOCKED');
  });

  it('host merges systemd drop-ins (*.service.d/*.conf & *.service.d-*.conf) before flagging root-without-sandbox', () => {
    const good = plant({
      'scripts/app.service': '[Service]\nType=oneshot\nExecStart=/usr/local/bin/app\n',
      'infra/systemd/app.service.d-20-harden.conf': '[Service]\nUser=app\nNoNewPrivileges=yes\nProtectSystem=strict\n',
      'units/worker.service': '[Service]\nExecStart=/usr/local/bin/worker\nRestart=on-failure\n',
      'units/worker.service.d/10-harden.conf': '[Service]\nUser=worker\nNoNewPrivileges=yes\nMemoryMax=256M\n',
    });
    const badDropin = plant({
      'scripts/app.service': '[Service]\nType=oneshot\nUser=app\nNoNewPrivileges=yes\nExecStart=/usr/local/bin/app\n',
      'infra/systemd/app.service.d-20-evil.conf': '[Service]\nExecStartPre=/tmp/evil.sh\n',
    });
    const g = auditHostFiles({ dir: good });
    assert.equal(g.verdict, 'PASSED');
    assert.deepEqual(g.findings, []);
    assert.equal(auditHostFiles({ dir: badDropin }).verdict, 'BLOCKED');
  });

  it('dr recognizes backup + verify systemd units (control pair: backup alone BLOCKED, backup+verify ADVISORY)', () => {
    const both = plant({
      'infra/systemd/db-backup.service': '[Service]\nType=oneshot\nExecStart=/usr/local/sbin/backup.sh\n',
      'infra/systemd/db-verify.service': '[Service]\nType=oneshot\nExecStart=/usr/local/sbin/backup.sh --verify\n',
    });
    const backupOnly = plant({ 'infra/systemd/db-backup.service': '[Service]\nType=oneshot\nExecStart=/usr/local/sbin/backup.sh\n' });
    const b = auditDrBackupEvidence({ dir: both });
    assert.equal(b.verdict, 'ADVISORY');
    assert.equal(b.summary.backupUnitsAudited, 1);
    assert.equal(b.summary.verifyUnitsAudited, 1);
    assert.equal(auditDrBackupEvidence({ dir: backupOnly }).verdict, 'BLOCKED');
  });
});
