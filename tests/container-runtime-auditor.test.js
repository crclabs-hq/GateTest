'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { RULES, auditContainerRuntime, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/container-runtime-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-runtime-audit.js');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runtime-audit-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
  }
}

const VULNERABLE_TREE = {
  'etc/docker/daemon.json': {
    icc: true, 'no-new-privileges': false, 'live-restore': false,
    'insecure-registries': ['10.0.0.5:5000'], hosts: ['tcp://0.0.0.0:2375'], tlsverify: false,
  },
  'etc/containerd/containerd-config.toml': [
    'version = 2', '[plugins."io.containerd.grpc.v1.cri"]',
    '  disable_apparmor = true', '  enable_unprivileged_icmp = true',
    '  insecure_skip_verify = true', '  privileged_without_host_devices = true',
  ].join('\n'),
  'profiles/seccomp-profile.json': {
    defaultAction: 'SCMP_ACT_ALLOW',
    syscalls: [{ names: ['ptrace', 'mount', 'bpf', 'read'], action: 'SCMP_ACT_ALLOW' }],
  },
};

const HARDENED_TREE = {
  'etc/docker/daemon.json': {
    icc: false, 'no-new-privileges': true, 'live-restore': true, 'userns-remap': 'default',
    'default-ulimits': { nofile: { Name: 'nofile', Hard: 65536, Soft: 32768 } },
    hosts: ['tcp://127.0.0.1:2376'], tlsverify: true,
  },
  'etc/containerd/config.toml': [
    'version = 2', '[plugins."io.containerd.grpc.v1.cri"]', '  # insecure_skip_verify = true',
    '  disable_apparmor = false', '  enable_unprivileged_icmp = false', '  privileged_without_host_devices = false',
  ].join('\n'),
  'profiles/seccomp-strict.json': {
    defaultAction: 'SCMP_ACT_ERRNO',
    syscalls: [
      { names: ['read', 'write', 'exit_group'], action: 'SCMP_ACT_ALLOW' },
      { names: ['ptrace', 'mount'], action: 'SCMP_ACT_ERRNO' },
    ],
  },
  'unrelated/config.toml': 'title = "cargo-workspace"\ninsecure_skip_verify = true\n',
  'node_modules/vendor/daemon.json': { icc: true, 'no-new-privileges': false },
};

describe('container-runtime-auditor', () => {
  it('control pair: vulnerable configs trigger all 4 rules and BLOCKED status', () => withTempDir((dir) => {
    writeFiles(dir, VULNERABLE_TREE);
    const report = auditContainerRuntime(dir);
    assert.equal(report.status, 'BLOCKED');
    assert.deepEqual(
      { files: report.summary.filesAudited, d: report.summary.dockerDaemons, c: report.summary.containerdConfigs, s: report.summary.seccompProfiles, adv: report.summary.advisory },
      { files: 3, d: 1, c: 1, s: 1, adv: 1 },
    );
    assert.ok(report.summary.blocking >= 10);
    const rules = new Set(report.findings.map((f) => f.rule));
    for (const r of Object.values(RULES)) assert.ok(rules.has(r), `expected rule ${r}`);
    assert.ok(report.findings.some((f) => f.rule === RULES.SECCOMP && /bpf, mount, ptrace/.test(f.message)));
  }));

  it('control pair: hardened configs return PASSED with 0 findings and ignore excluded/unrelated files', () => withTempDir((dir) => {
    writeFiles(dir, HARDENED_TREE);
    const report = auditContainerRuntime(dir);
    assert.equal(report.status, 'PASSED');
    assert.equal(report.summary.filesAudited, 3);
    assert.equal(report.findings.length, 0);
    assert.equal(report.notChecked.length, 0);
  }));

  it('returns NOT CHECKED on empty directory and CLI exits 2', () => withTempDir((dir) => {
    const report = auditContainerRuntime(dir);
    assert.equal(report.status, 'NOT CHECKED');
    assert.equal(report.summary.filesAudited, 0);
    const cli = spawnSync(process.execPath, [CLI, '--target', dir, '--format', 'json'], { encoding: 'utf8' });
    assert.equal(cli.status, 2);
    assert.equal(JSON.parse(cli.stdout).status, 'NOT CHECKED');
  }));

  it('ADVISORY status exits 0 normally and 1 under --strict', () => withTempDir((dir) => {
    writeFiles(dir, { 'daemon.json': { icc: false, 'no-new-privileges': true, 'userns-remap': 'default', tlsverify: true } });
    const norm = spawnSync(process.execPath, [CLI, '--target', dir], { encoding: 'utf8' });
    assert.equal(norm.status, 0);
    assert.equal(JSON.parse(norm.stdout).status, 'ADVISORY');
    const strict = spawnSync(process.execPath, [CLI, '--target', dir, '--strict'], { encoding: 'utf8' });
    assert.equal(strict.status, 1);
  }));

  it('CLI formats (json, md, sarif) and Ed25519 DSSE signing verify & reject tampering', () => withTempDir((dir) => {
    writeFiles(dir, VULNERABLE_TREE);
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const keyPath = path.join(dir, 'ed25519.pem');
    const outPath = path.join(dir, 'out.json');
    fs.writeFileSync(keyPath, kp.privateKey, 'utf8');

    const jsonRun = spawnSync(process.execPath, [CLI, '--target', dir, '--format', 'json', '--sign-key', keyPath, '--out', outPath], { encoding: 'utf8' });
    assert.equal(jsonRun.status, 1);
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.status, 'BLOCKED');
    assert.equal(verifyDsse(parsed.dsse, kp.publicKey).verified, true);
    assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from(JSON.stringify({ tampered: true })).toString('base64') }, kp.publicKey).verified, false);
    const other = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    assert.equal(verifyDsse(signDsse(parsed, kp.privateKey), other.publicKey).verified, false);

    const mdRun = spawnSync(process.execPath, [CLI, '--target', dir, '--format', 'md'], { encoding: 'utf8' });
    assert.equal(mdRun.status, 1);
    assert.equal(formatMarkdown(parsed), mdRun.stdout);

    const sarifRun = spawnSync(process.execPath, [CLI, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' });
    assert.equal(sarifRun.status, 1);
    const sarif = JSON.parse(sarifRun.stdout);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, parsed.findings.length);
    assert.equal(formatSarif(parsed).runs[0].results.length, parsed.findings.length);
  }));
});
