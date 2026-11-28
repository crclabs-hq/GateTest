'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CI_POSTURE_PREDICATE_TYPE, auditWorkflowContent, auditCiWorkflows, toSarif, renderMarkdown, signCiPostureReport, verifyCiPostureEnvelope } = require('../src/core/ci-workflow-posture');

const CLI = path.resolve(__dirname, '../bin/gatetest-ci-audit.js');
const SHA40 = 'b4ffde65f46336ab88eb53be808477a3936bae11';
const SHA64 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const tmpDirs = [];
const mkTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ci-posture-')); tmpDirs.push(d); return d; };
const writeFile = (root, rel, content) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, 'utf8'); return p; };
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const HARDENED_GH = [
  'name: Hardened CI', 'on: [push, pull_request]', 'permissions:', '  contents: read', 'jobs:', '  verify:',
  '    runs-on: ubuntu-latest', '    steps:', `      - uses: actions/checkout@${SHA40} # v4.1.1`,
  '      - uses: ./local/action', `      - uses: docker://alpine@sha256:${SHA64}`,
  '      - run: |', '          echo "$PR_TITLE"', '          curl -fsSL https://example.com/tool.sh -o tool.sh',
  '          # curl https://example.com/ignored.sh | sh', '        env:', '          PR_TITLE: ${{ github.event.pull_request.title }}',
].join('\n');

describe('ci-workflow-posture: control pairs for all 6 rules', () => {
  it('hardened quiet control workflow passes cleanly with 0 findings', () => {
    const res = auditWorkflowContent(HARDENED_GH, '.github/workflows/ci.yml');
    assert.equal(res.platform, 'github');
    assert.deepEqual(res.findings, []);
  });

  it('rule 1 (ci:unpinned-action-ref): fires on floating tags & unpinned docker; quiet on SHA & digest', () => {
    const bad = 'on: push\npermissions: read-all\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n      - uses: org/tool@main\n      - uses: docker://alpine:latest\n';
    const hits = auditWorkflowContent(bad, '.github/workflows/ci.yml').findings.filter((f) => f.ruleId === 'ci:unpinned-action-ref');
    assert.equal(hits.length, 3);
    assert.ok(hits.every((h) => h.severity === 'BLOCKED'));
  });

  it('rule 2 (ci:pull-request-target-head-checkout): fires on pull_request_target + head ref; quiet on pull_request or base checkout', () => {
    const bad = `on:\n  pull_request_target:\n    types: [opened]\npermissions: read-all\njobs:\n  pr:\n    steps:\n      - uses: actions/checkout@${SHA40}\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`;
    const safeBase = `on: pull_request_target\npermissions: read-all\njobs:\n  pr:\n    steps:\n      - uses: actions/checkout@${SHA40}\n`;
    assert.equal(auditWorkflowContent(bad, '.github/workflows/pr.yml').findings.filter((f) => f.ruleId === 'ci:pull-request-target-head-checkout').length, 1);
    assert.equal(auditWorkflowContent(safeBase, '.github/workflows/pr.yml').findings.length, 0);
    assert.equal(auditWorkflowContent(bad.replace('pull_request_target', 'pull_request'), '.github/workflows/pr.yml').findings.length, 0);
  });

  it('rule 3 (ci:workflow-script-injection): fires on direct untrusted expr in run:; quiet when passed via env:', () => {
    const bad = 'on: issues\npermissions: read-all\njobs:\n  t:\n    steps:\n      - run: echo "${{ github.event.issue.title }}"\n      - run: |\n          printf "%s" "${{ github.head_ref }}"\n';
    assert.equal(auditWorkflowContent(bad, '.github/workflows/t.yml').findings.filter((f) => f.ruleId === 'ci:workflow-script-injection').length, 2);
    assert.equal(auditWorkflowContent(HARDENED_GH, '.github/workflows/ci.yml').findings.length, 0);
  });

  it('rule 4 (ci:write-all-permissions): fires at workflow and job levels; quiet on least privilege', () => {
    const bad = `on: push\npermissions: write-all\njobs:\n  j:\n    permissions: write-all\n    steps:\n      - uses: actions/checkout@${SHA40}\n`;
    assert.equal(auditWorkflowContent(bad, '.github/workflows/w.yml').findings.filter((f) => f.ruleId === 'ci:write-all-permissions').length, 2);
    assert.equal(auditWorkflowContent(HARDENED_GH, '.github/workflows/w.yml').findings.length, 0);
  });

  it('rule 5 (ci:unverified-curl-pipe-shell): fires on curl|bash and gitlab wget|sh; quiet on verified download', () => {
    const ghBad = 'on: push\npermissions: read-all\njobs:\n  j:\n    steps:\n      - run: curl -fsSL https://example.com/install.sh | bash\n';
    const glBad = 'build:\n  script:\n    - wget -qO- https://example.com/install.sh | sh\n';
    assert.equal(auditWorkflowContent(ghBad, '.github/workflows/c.yml').findings.filter((f) => f.ruleId === 'ci:unverified-curl-pipe-shell').length, 1);
    assert.equal(auditWorkflowContent(glBad, '.gitlab-ci.yml').findings.filter((f) => f.ruleId === 'ci:unverified-curl-pipe-shell').length, 1);
    assert.equal(auditWorkflowContent('build:\n  script:\n    - npm test\n', '.gitlab-ci.yml').findings.length, 0);
  });

  it('rule 6 (ci:missing-explicit-permissions): ADVISORY on Actions without permissions; quiet on GitLab', () => {
    const dir = mkTmp();
    writeFile(dir, '.forgejo/workflows/ci.yml', `on: push\njobs:\n  j:\n    steps:\n      - uses: actions/checkout@${SHA40}\n`);
    const report = auditCiWorkflows({ dir });
    assert.equal(report.verdict, 'ADVISORY');
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].ruleId, 'ci:missing-explicit-permissions');
  });
});

describe('ci-workflow-posture: honesty, discovery, SARIF 2.1.0, DSSE & CLI', () => {
  it('returns NOT CHECKED for empty repo, missing dir, and symlinked workflow', () => {
    const empty = mkTmp();
    assert.equal(auditCiWorkflows({ dir: empty }).verdict, 'NOT CHECKED');
    assert.equal(auditCiWorkflows({ dir: path.join(empty, 'missing') }).verdict, 'NOT CHECKED');
    const symRepo = mkTmp();
    const real = writeFile(symRepo, 'outside.yml', HARDENED_GH);
    fs.mkdirSync(path.join(symRepo, '.github/workflows'), { recursive: true });
    fs.symlinkSync(real, path.join(symRepo, '.github/workflows/link.yml'));
    const symReport = auditCiWorkflows({ dir: symRepo });
    assert.equal(symReport.verdict, 'NOT CHECKED');
    assert.equal(symReport.notChecked[0].code, 'SYMLINK_REJECTED');
  });

  it('discovers multi-platform workflows, digests, SARIF 2.1.0, Markdown, and Ed25519 DSSE sign/verify + tamper reject', () => {
    const dir = mkTmp();
    writeFile(dir, '.github/workflows/ci.yml', HARDENED_GH);
    writeFile(dir, '.merjax/workflows/check.yml', HARDENED_GH);
    writeFile(dir, '.gitlab-ci.yml', 'test:\n  script:\n    - echo ok\n');
    const report = auditCiWorkflows({ dir });
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.workflows.length, 3);
    assert.ok(report.workflows.every((w) => /^[0-9a-f]{64}$/.test(w.sha256)));
    assert.equal(toSarif(report).version, '2.1.0');
    assert.equal(toSarif(report).runs[0].tool.driver.rules.length, 6);
    assert.match(renderMarkdown(report), /Verdict.*`PASSED`/);

    const { publicKey, privateKey } = genKeypair();
    const env = signCiPostureReport(report, privateKey);
    const verified = verifyCiPostureEnvelope(env, publicKey);
    assert.equal(verified.ok, true);
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.statement.predicateType, CI_POSTURE_PREDICATE_TYPE);
    assert.equal(verifyCiPostureEnvelope({ ...env, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
    assert.equal(verifyCiPostureEnvelope(env, genKeypair().publicKey).ok, false);
  });

  it('CLI exits 0 (PASSED/ADVISORY/verified), 1 (BLOCKED/tampered), and 2 (NOT CHECKED/symlink/invalid args)', () => {
    const dir = mkTmp(), outDir = mkTmp(), { publicKey, privateKey } = genKeypair();
    const privPath = writeFile(outDir, 'priv.pem', privateKey), pubPath = writeFile(outDir, 'pub.pem', publicKey);
    const envPath = path.join(outDir, 'posture.dsse.json'), sarifPath = path.join(outDir, 'posture.sarif.json');
    assert.equal(runCli(['--dir', dir]).status, 2);
    assert.equal(runCli(['--bogus']).status, 2);
    const symFile = path.join(outDir, 'sym.yml');
    const advFile = writeFile(outDir, 'adv.yml', `on: push\njobs:\n  j:\n    steps:\n      - uses: actions/checkout@${SHA40}\n`);
    fs.symlinkSync(advFile, symFile);
    assert.equal(runCli(['--file', symFile]).status, 2);
    assert.equal(runCli(['--file', advFile]).status, 0);

    writeFile(dir, '.github/workflows/ci.yml', HARDENED_GH);
    const okRun = runCli(['--dir', dir, '--sign-key', privPath, '--out', envPath, '--sarif', sarifPath, '--json']);
    assert.equal(okRun.status, 0);
    assert.equal(JSON.parse(okRun.stdout).verdict, 'PASSED');
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    assert.equal(runCli(['--verify', envPath, '--pubkey', pubPath, '--json']).status, 0);

    const envObj = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    envObj.signatures[0].sig = Buffer.alloc(64, 7).toString('base64');
    fs.writeFileSync(envPath, JSON.stringify(envObj));
    assert.equal(runCli(['--verify', envPath, '--pubkey', pubPath]).status, 1);

    writeFile(dir, '.github/workflows/bad.yml', 'on: push\npermissions: write-all\njobs:\n  j:\n    steps:\n      - uses: actions/checkout@v4\n');
    assert.equal(runCli(['--dir', dir]).status, 1);
  });
});
