'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { auditCiRunnerConfigs, formatMarkdown, formatSarif, verifyDsse } = require('../src/core/ci-runner-sandbox-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-runner-audit.js');
const VULN_TOKENS = ['runner-tok-example-99887766', 'fg-runner-example-55443322', 'bk-agent-example-11223344']; // merjax:allow-secret

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-audit-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

const VULN_FILES = {
  'gitlab/config.toml': [
    '[[runners]]', '  name = "shared-runner"', '  url = "http://gitlab.corp.internal/"',
    `  token = "${VULN_TOKENS[0]}"`, '  executor = "shell"', '  tls_verify = false',
    '  [runners.docker]', '    privileged = true', '    network_mode = "host"',
    '    cap_add = ["SYS_ADMIN"]', '    disable_cache = false',
    '    volumes = ["/var/run/docker.sock:/var/run/docker.sock", "/tmp:/tmp"]',
  ].join('\n'),
  'forgejo-runner.yaml': [
    'runner:', '  instance: http://forgejo.corp.internal', `  token: ${VULN_TOKENS[1]}`,
    '  ephemeral: false', '  insecure: true',
    'container:', '  privileged: true', '  network: host',
    '  volumes:', '    - /var/run/docker.sock:/var/run/docker.sock',
  ].join('\n'),
  'buildkite-agent.cfg': `token="${VULN_TOKENS[2]}"\nendpoint="http://agent.corp.internal/v3"\ndisconnect-after-job=false\n`,
};

const HARDENED_FILES = {
  'gitlab/config.toml': [
    '[[runners]]', '  name = "isolated-runner"', '  url = "https://gitlab.corp.internal/"',
    '  token = "${GITLAB_RUNNER_TOKEN}"', '  executor = "docker"', '  tls_verify = true',
    '  [runners.docker]', '    privileged = false', '    disable_cache = true', '    volumes = ["/cache"]',
  ].join('\n'),
  'forgejo-runner.yaml': [
    'runner:', '  instance: https://forgejo.corp.internal', '  token: ${FORGEJO_RUNNER_TOKEN}',
    '  ephemeral: true', '  insecure: false',
    'container:', '  privileged: false', '  network: bridge',
  ].join('\n'),
  'buildkite-agent.cfg': 'token="${BUILDKITE_AGENT_TOKEN}"\nendpoint="https://agent.buildkite.com/v3"\ndisconnect-after-job=true\n',
  '.cargo/config.toml': '[build]\njobs = 4\n',
  'node_modules/gitlab-runner.toml': '[[runners]]\n  privileged = true\n',
};

describe('ci-runner-sandbox-auditor', () => {
  it('flags all 4 rules on vulnerable configs without leaking raw tokens', () => withTempDir((dir) => {
    writeFiles(dir, VULN_FILES);
    const report = auditCiRunnerConfigs(dir);
    assert.equal(report.status, 'BLOCKED');
    assert.equal(report.summary.filesAudited, 3);
    assert.equal(report.summary.gitlabRunners, 1);
    assert.equal(report.summary.genericRunners, 2);
    const rules = new Set(report.findings.map((f) => f.rule));
    for (const r of ['security:runner-privileged-or-docker-sock', 'security:runner-shell-executor-unisolated', 'security:runner-plaintext-token', 'tls-security:runner-tls-disabled']) {
      assert.ok(rules.has(r), `expected rule ${r}`);
    }
    const serialized = JSON.stringify(report) + formatMarkdown(report) + JSON.stringify(formatSarif(report));
    for (const tok of VULN_TOKENS) assert.ok(!serialized.includes(tok), 'raw token must never leak');
    assert.ok(serialized.includes('<redacted>'));
  }));

  it('passes hardened ephemeral runners and skips excluded dirs and non-runner config.toml', () => withTempDir((dir) => {
    writeFiles(dir, HARDENED_FILES);
    const report = auditCiRunnerConfigs(dir);
    assert.equal(report.status, 'PASSED');
    assert.equal(report.findings.length, 0);
    assert.equal(report.summary.filesAudited, 3);
    assert.equal(report.summary.blocking, 0);
  }));

  it('returns NOT CHECKED on an empty directory', () => withTempDir((dir) => {
    const report = auditCiRunnerConfigs(dir);
    assert.equal(report.status, 'NOT CHECKED');
    assert.equal(report.summary.filesAudited, 0);
    assert.equal(report.findings.length, 0);
  }));

  it('CLI emits json, md, sarif and signs verifiable Ed25519 DSSE envelopes that reject tampering', () => withTempDir((dir) => {
    const cleanDir = path.join(dir, 'clean'), vulnDir = path.join(dir, 'vuln'), emptyDir = path.join(dir, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    writeFiles(cleanDir, HARDENED_FILES);
    writeFiles(vulnDir, VULN_FILES);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const privPath = path.join(dir, 'key.pem'), outPath = path.join(dir, 'out.json');
    fs.writeFileSync(privPath, privateKey, 'utf8');

    const okJson = JSON.parse(execFileSync(process.execPath, [CLI, '--target', cleanDir, '--format', 'json', '--sign-key', privPath, '--out', outPath], { encoding: 'utf8' }));
    assert.equal(okJson.status, 'PASSED');
    assert.equal(verifyDsse(okJson.dsse, publicKey).ok, true);
    assert.equal(verifyDsse({ ...okJson.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);

    const mdRun = spawnSync(process.execPath, [CLI, '--target', vulnDir, '--format', 'md'], { encoding: 'utf8' });
    assert.equal(mdRun.status, 1);
    assert.match(mdRun.stdout, /security:runner-plaintext-token/);
    for (const tok of VULN_TOKENS) assert.ok(!mdRun.stdout.includes(tok));

    const sarifRun = spawnSync(process.execPath, [CLI, '--target', vulnDir, '--format', 'sarif'], { encoding: 'utf8' });
    assert.equal(sarifRun.status, 1);
    const sarif = JSON.parse(sarifRun.stdout);
    assert.equal(sarif.version, '2.1.0');
    assert.ok(sarif.runs[0].results.length >= 4);

    const emptyRun = spawnSync(process.execPath, [CLI, '--target', emptyDir], { encoding: 'utf8' });
    assert.equal(emptyRun.status, 2);
    assert.equal(JSON.parse(emptyRun.stdout).status, 'NOT CHECKED');
  }));
});
