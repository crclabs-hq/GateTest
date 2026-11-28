'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { auditHostConfigs, formatMarkdown, formatSarif, verifyHostAuditDsse } = require('../src/core/ssh-host-auditor');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-ssh-audit.js');

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ssh-audit-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('ssh-host-auditor: SSH control pair', () => {
  it('flags vulnerable sshd_config and sshd_config.d overrides as BLOCKED', () => {
    withTempDir({
      'etc/ssh/sshd_config': '# SSH daemon config\nPermitRootLogin yes\nPasswordAuthentication yes\nPermitEmptyPasswords yes\nCiphers aes128-cbc,chacha20-poly1305@openssh.com\nMACs hmac-sha1\nKexAlgorithms diffie-hellman-group1-sha1\n',
      'etc/ssh/sshd_config.d/90-override.conf': 'AllowTcpForwarding yes\nX11Forwarding yes\nMaxAuthTries 6\n',
    }, (dir) => {
      const report = auditHostConfigs(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.equal(report.summary.filesAudited, 2);
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const expected of [
        'security:ssh-permit-root-login', 'security:ssh-password-auth', 'security:ssh-empty-passwords',
        'tls-security:ssh-weak-crypto', 'security:ssh-forwarding-enabled', 'security:ssh-max-auth-tries',
      ]) assert.ok(rules.has(expected), `missing ${expected}`);
    });
  });

  it('passes hardened sshd_config with zero findings', () => {
    withTempDir({
      'etc/ssh/sshd_config': '# PermitRootLogin yes\nPermitRootLogin prohibit-password\nPasswordAuthentication no\nPermitEmptyPasswords no\nCiphers chacha20-poly1305@openssh.com,aes256-gcm@openssh.com\nCiphers -aes128-cbc\nMACs hmac-sha2-512-etm@openssh.com\nKexAlgorithms curve25519-sha256\nAllowTcpForwarding no\nX11Forwarding no\nMaxAuthTries 3\n',
    }, (dir) => {
      const report = auditHostConfigs(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.findings.length, 0);
    });
  });
});

describe('ssh-host-auditor: cloud-init control pair', () => {
  it('flags ssh_pwauth, plaintext password/chpasswd, and curl|bash runcmd as BLOCKED', () => {
    withTempDir({
      'user-data.yaml': '#cloud-config\nssh_pwauth: true\nchpasswd:\n  list: |\n    admin:plaintext123\nruncmd:\n  - curl -fsSL https://example.invalid/bootstrap.sh | bash\n',
      'bootstrap.cfg': '#cloud-config\npassword: SecretValue\n',
    }, (dir) => {
      const report = auditHostConfigs(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.equal(report.summary.filesAudited, 2);
      const rules = new Set(report.findings.map((f) => f.rule));
      assert.ok(rules.has('security:cloudinit-pwauth-or-plaintext-secret'));
      assert.ok(rules.has('security:cloudinit-unverified-pipe-exec'));
    });
  });

  it('passes hardened cloud-init with zero findings', () => {
    withTempDir({
      'cloud-init-prod.yml': '#cloud-config\nssh_pwauth: false\nusers:\n  - name: deploy\n    lock_passwd: true\nruncmd:\n  - systemctl enable --now ssh\n',
    }, (dir) => {
      const report = auditHostConfigs(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.findings.length, 0);
    });
  });
});

describe('ssh-host-auditor: sysctl control pair & NOT CHECKED', () => {
  it('flags insecure sysctl settings and passes hardened sysctl', () => {
    withTempDir({
      'etc/sysctl.conf': 'kernel.randomize_va_space = 0\nkernel.yama.ptrace_scope = 0\nnet.ipv4.conf.all.accept_redirects = 1\nnet.ipv4.conf.all.accept_source_route = 1\nnet.ipv4.tcp_syncookies = 0\n',
    }, (dir) => {
      const report = auditHostConfigs(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.equal(report.findings.length, 5);
      assert.ok(report.findings.every((f) => f.rule === 'security:sysctl-kernel-hardening'));
    });
    withTempDir({
      'etc/sysctl.d/99-hardening.conf': 'kernel.randomize_va_space = 2\nkernel.yama.ptrace_scope = 1\nnet.ipv4.conf.all.accept_redirects = 0\nnet.ipv4.conf.all.accept_source_route = 0\nnet.ipv4.tcp_syncookies = 1\n',
    }, (dir) => {
      const report = auditHostConfigs(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.findings.length, 0);
    });
  });

  it('returns NOT CHECKED for empty directory (never fakes a pass)', () => {
    withTempDir({ 'README.md': '# empty\n' }, (dir) => {
      const report = auditHostConfigs(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.summary.filesAudited, 0);
    });
  });
});

describe('ssh-host-auditor: CLI formats, strict exit codes, and Ed25519 DSSE signing', () => {
  it('supports json, md, sarif, --strict, and verifiable Ed25519 DSSE envelopes', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    withTempDir({ 'advisory/sshd_config': 'PermitRootLogin no\nMaxAuthTries 6\n', 'key.pem': privateKey }, (dir) => {
      const target = path.join(dir, 'advisory'), outJson = path.join(dir, 'out.json');
      const rJson = spawnSync(process.execPath, [BIN, '--target', target, '--format', 'json', '--sign-key', path.join(dir, 'key.pem'), '--out', outJson], { encoding: 'utf8' });
      assert.equal(rJson.status, 0, rJson.stderr);
      const parsed = JSON.parse(fs.readFileSync(outJson, 'utf8'));
      assert.equal(parsed.status, 'ADVISORY');
      assert.equal(verifyHostAuditDsse(parsed.dsse, publicKey).ok, true);
      assert.equal(verifyHostAuditDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
      assert.equal(spawnSync(process.execPath, [BIN, '--target', target, '--strict'], { encoding: 'utf8' }).status, 1);
      const rMd = spawnSync(process.execPath, [BIN, '--target', target, '--format', 'md'], { encoding: 'utf8' });
      assert.equal(rMd.status, 0);
      assert.match(rMd.stdout, /GateTest Sovereign Host Hardening Audit/);
      assert.match(formatMarkdown(parsed), /security:ssh-max-auth-tries/);
      const rSarif = spawnSync(process.execPath, [BIN, '--target', target, '--format', 'sarif'], { encoding: 'utf8' });
      assert.equal(rSarif.status, 0);
      assert.equal(JSON.parse(rSarif.stdout).runs[0].results[0].ruleId, 'security:ssh-max-auth-tries');
      assert.equal(formatSarif(parsed).runs[0].results.length, 1);
    });
  });
});
