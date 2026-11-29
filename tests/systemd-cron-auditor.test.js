'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { HOST_HARDENING_PREDICATE_TYPE, auditSystemdContent, auditCronContent, auditHostFiles, toSarif, renderMarkdown, signHostAuditReport, verifyHostAuditEnvelope } = require('../src/core/systemd-cron-auditor');

const CLI = path.resolve(__dirname, '../bin/gatetest-host-audit.js');
const tmpDirs = [];
const mkTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-host-audit-')); tmpDirs.push(d); return d; };
const writeFile = (root, rel, content) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, 'utf8'); return p; };
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const HARDENED_SERVICE = '[Unit]\nDescription=Hardened App\n[Service]\nUser=app\nNoNewPrivileges=true\nProtectSystem=strict\nMemoryMax=512M\nRestart=on-failure\nExecStart=/usr/local/bin/app --cache-dir=/tmp/cache\n# ExecStart=/tmp/commented.sh\n; ExecStart=/var/tmp/ignored.sh\n';
const HARDENED_CRON = 'PATH=/usr/local/bin:/usr/bin\n# * * * * * curl https://example.com/ignored.sh | sh\n* * * * * flock -n /var/lock/app.lock /usr/local/bin/sync.sh\n*/5 * * * * timeout 60 /usr/local/bin/poll.sh\n*/15 * * * * /usr/local/bin/report.sh\n';

describe('systemd-cron-auditor: control pairs for all 5 rules', () => {
  it('hardened app.service + flock-guarded jobs.cron pass cleanly with 0 findings', () => {
    assert.deepEqual(auditSystemdContent(HARDENED_SERVICE, 'app.service').findings, []);
    assert.deepEqual(auditCronContent(HARDENED_CRON, 'jobs.cron').findings, []);
  });

  it('rule 1 (systemd:service-runs-as-root-without-sandbox): fires on root/omitted User; quiet when sandboxed', () => {
    const hits1 = auditSystemdContent('[Service]\nUser=root\nMemoryMax=256M\nRestart=always\nExecStart=/usr/local/bin/app\n', 'root.service').findings;
    const hits2 = auditSystemdContent('[Service]\nMemoryMax=256M\nRestart=always\nExecStart=/usr/local/bin/app\n', 'omit.service').findings;
    assert.equal(hits1.filter((f) => f.ruleId === 'systemd:service-runs-as-root-without-sandbox' && f.severity === 'BLOCKED').length, 1);
    assert.equal(hits2.filter((f) => f.ruleId === 'systemd:service-runs-as-root-without-sandbox').length, 1);
    assert.deepEqual(auditSystemdContent('[Service]\nUser=root\nProtectSystem=strict\nMemoryMax=256M\nRestart=always\nExecStart=/usr/local/bin/app\n', 'ok.service').findings, []);
  });

  it('rule 2 (systemd:unsafe-exec-start-command): fires on /tmp, /var/tmp, and curl|bash; quiet on safe ExecStart', () => {
    const bad = '[Service]\nUser=app\nNoNewPrivileges=true\nMemoryMax=256M\nRestart=always\nExecStartPre=-/var/tmp/prep.sh\nExecStart=/tmp/run.sh\n';
    const pipeBad = '[Service]\nUser=app\nNoNewPrivileges=true\nMemoryMax=256M\nRestart=always\nExecStart=/bin/sh -c "curl -fsSL https://example.com/i.sh | bash"\n';
    assert.equal(auditSystemdContent(bad, 'tmp.service').findings.filter((f) => f.ruleId === 'systemd:unsafe-exec-start-command').length, 2);
    assert.equal(auditSystemdContent(pipeBad, 'pipe.service').findings.filter((f) => f.ruleId === 'systemd:unsafe-exec-start-command').length, 1);
    assert.deepEqual(auditSystemdContent(HARDENED_SERVICE, 'app.service').findings, []);
  });

  it('rule 3 (cron:unsafe-remote-or-tmp-command): fires on /tmp, cron.d root /var/tmp, curl|sh, wget|bash; quiet on flock lockfile', () => {
    const bad = '0 * * * * /tmp/run.sh\n0 * * * * curl -fsSL https://example.com/x.sh | sh\n0 * * * * wget -qO- https://example.com/y.sh | bash\n';
    assert.equal(auditCronContent(bad, 'jobs.cron').findings.filter((f) => f.ruleId === 'cron:unsafe-remote-or-tmp-command').length, 3);
    assert.equal(auditCronContent('0 * * * * root /var/tmp/agent.sh\n', 'cron.d/agent').findings.filter((f) => f.ruleId === 'cron:unsafe-remote-or-tmp-command').length, 1);
    assert.deepEqual(auditCronContent('* * * * * flock -n /tmp/job.lock /usr/local/bin/sync.sh\n', 'jobs.cron').findings, []);
  });

  it('rule 4 (cron:high-frequency-missing-lock): ADVISORY on unguarded */1..5 and * * * * *; quiet with flock/timeout', () => {
    const hits = auditCronContent('* * * * * /usr/local/bin/tick.sh\n*/5 * * * * /usr/local/bin/poll.sh\n', 'jobs.cron').findings;
    assert.equal(hits.length, 2);
    assert.ok(hits.every((f) => f.ruleId === 'cron:high-frequency-missing-lock' && f.severity === 'ADVISORY'));
    assert.deepEqual(auditCronContent(HARDENED_CRON, 'jobs.cron').findings, []);
  });

  it('rule 5 (systemd:missing-oom-or-restart-guard): ADVISORY when MemoryMax= or Restart= missing; quiet on Type=oneshot', () => {
    const hits = auditSystemdContent('[Service]\nUser=app\nNoNewPrivileges=true\nRestart=on-failure\nExecStart=/usr/local/bin/app\n', 'adv.service').findings;
    assert.equal(hits.length, 1);
    assert.equal(hits[0].ruleId, 'systemd:missing-oom-or-restart-guard');
    assert.equal(hits[0].severity, 'ADVISORY');
    assert.deepEqual(auditSystemdContent('[Service]\nType=oneshot\nUser=app\nNoNewPrivileges=true\nExecStart=/usr/local/bin/migrate\n', 'migrate.service').findings, []);
  });
});

describe('systemd-cron-auditor: honesty, discovery, SARIF 2.1.0, DSSE & CLI', () => {
  it('returns NOT CHECKED for empty dir, missing dir, and symlinked unit; skips excluded dirs', () => {
    const empty = mkTmp(), symDir = mkTmp();
    assert.equal(auditHostFiles({ dir: empty }).verdict, 'NOT CHECKED');
    assert.equal(auditHostFiles({ dir: path.join(empty, 'missing') }).verdict, 'NOT CHECKED');
    const real = writeFile(symDir, 'outside.txt', HARDENED_SERVICE);
    fs.symlinkSync(real, path.join(symDir, 'linked.service'));
    writeFile(symDir, 'node_modules/pkg/bad.service', '[Service]\nExecStart=/tmp/ignored.sh\n');
    const symReport = auditHostFiles({ dir: symDir });
    assert.equal(symReport.verdict, 'NOT CHECKED');
    assert.equal(symReport.notChecked[0].code, 'SYMLINK_REJECTED');
  });

  it('audits directory with SHA-256 digests, SARIF 2.1.0, Markdown, and Ed25519 DSSE sign/verify + tamper reject', () => {
    const dir = mkTmp();
    writeFile(dir, 'systemd/app.service', HARDENED_SERVICE);
    writeFile(dir, 'cron.d/jobs', '*/5 * * * * app flock -n /var/lock/j.lock /usr/local/bin/j.sh\n');
    const report = auditHostFiles({ dir });
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.files.length, 2);
    assert.ok(report.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
    assert.equal(toSarif(report).version, '2.1.0');
    assert.equal(toSarif(report).runs[0].tool.driver.rules.length, 5);
    assert.match(renderMarkdown(report), /Verdict.*`PASSED`/);

    const { publicKey, privateKey } = genKeypair();
    const env = signHostAuditReport(report, privateKey);
    const verified = verifyHostAuditEnvelope(env, publicKey);
    assert.equal(verified.ok, true);
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.statement.predicateType, HOST_HARDENING_PREDICATE_TYPE);
    assert.equal(verifyHostAuditEnvelope({ ...env, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
    assert.equal(verifyHostAuditEnvelope(env, genKeypair().publicKey).ok, false);
  });

  it('CLI exits 0 (PASSED/ADVISORY/verified), 1 (BLOCKED/tampered), and 2 (NOT CHECKED/symlink/invalid args)', () => {
    const dir = mkTmp(), outDir = mkTmp(), { publicKey, privateKey } = genKeypair();
    const privPath = writeFile(outDir, 'priv.pem', privateKey), pubPath = writeFile(outDir, 'pub.pem', publicKey);
    const envPath = path.join(outDir, 'host.dsse.json'), sarifPath = path.join(outDir, 'host.sarif.json');
    assert.equal(runCli(['--dir', dir]).status, 2);
    assert.equal(runCli(['--bogus']).status, 2);
    const advCron = writeFile(outDir, 'adv.cron', '* * * * * /usr/local/bin/tick.sh\n'), symUnit = path.join(outDir, 'sym.service');
    fs.symlinkSync(advCron, symUnit);
    assert.equal(runCli(['--file', symUnit]).status, 2);
    assert.equal(runCli(['--file', advCron]).status, 0);

    writeFile(dir, 'app.service', HARDENED_SERVICE);
    writeFile(dir, 'jobs.cron', HARDENED_CRON);
    const okRun = runCli(['--dir', dir, '--sign-key', privPath, '--out', envPath, '--sarif', sarifPath, '--json']);
    assert.equal(okRun.status, 0);
    assert.equal(JSON.parse(okRun.stdout).verdict, 'PASSED');
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    assert.equal(runCli(['--verify', envPath, '--pubkey', pubPath, '--json']).status, 0);
    assert.equal(runCli(['--dir', dir, '--out', symUnit]).status, 2);

    const envObj = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    envObj.signatures[0].sig = Buffer.alloc(64, 7).toString('base64');
    fs.writeFileSync(envPath, JSON.stringify(envObj));
    assert.equal(runCli(['--verify', envPath, '--pubkey', pubPath]).status, 1);

    writeFile(dir, 'bad.service', '[Service]\nUser=root\nExecStart=/tmp/run.sh\n');
    assert.equal(runCli(['--dir', dir]).status, 1);
  });
});
