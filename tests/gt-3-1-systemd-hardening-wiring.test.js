'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { runCli } = require('../scripts/ops/verify-systemd-hardening');
const SystemdModule = require('../src/modules/systemd');

const CLI_PATH = path.resolve(__dirname, '../scripts/ops/verify-systemd-hardening.js');
const REPO_INFRA_SYSTEMD = path.resolve(__dirname, '../infra/systemd');

const HARDENED_UNIT = [
  '[Unit]',
  'Description=Hardened Web App',
  '[Service]',
  'Type=simple',
  'User=appuser',
  'EnvironmentFile=/etc/app/prod.env',
  'Environment=NODE_ENV=production',
  'ExecStart=/usr/bin/node /opt/app/server.js',
  'Restart=on-failure',
  'StandardOutput=journal',
  'StandardError=journal',
  'NoNewPrivileges=yes',
  'PrivateTmp=yes',
  'ProtectSystem=strict',
  'ProtectHome=yes',
  'ProtectKernelTunables=yes',
  'CapabilityBoundingSet=',
  'MemoryMax=1024M',
  '[Install]',
  'WantedBy=multi-user.target',
].join('\n');

const WEAK_UNIT = [
  '[Unit]',
  'Description=Weak Service',
  '[Service]',
  'Type=simple',
  'User=root',
  'Environment=API_KEY=super-secret-value-123',
  'ExecStart=/usr/bin/node /opt/app/server.js',
  'Restart=on-failure',
  'StandardOutput=journal',
  'CapabilityBoundingSet=CAP_SYS_ADMIN',
  '[Install]',
  'WantedBy=multi-user.target',
].join('\n');

function execCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', timeout: 15000 });
}

async function runSystemdModule(files) {
  const tmp = makeTempDir('gt-3-1-sysmod-');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  const checks = [];
  const result = { checks, addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } };
  await new SystemdModule().run(result, { projectRoot: tmp });
  return checks;
}

describe('GT-3.1 ops verifier CLI: scripts/ops/verify-systemd-hardening.js', () => {
  it('exits 0 PASSED on hardened dir, 1 BLOCKED on weak/secret dir, and 2 NOT CHECKED on empty/missing/bad args', () => {
    const emptyDir = makeTempDir('gt-3-1-cli-empty-');
    const cleanDir = makeTempDir('gt-3-1-cli-clean-');
    const badDir = makeTempDir('gt-3-1-cli-bad-');

    const miss = runCli(['--dir', path.join(emptyDir, 'missing'), '--json']);
    assert.equal(miss.exitCode, 2);
    assert.equal(JSON.parse(miss.stdout).status, 'NOT CHECKED');

    const empty = execCli(['--dir', emptyDir, '--json']);
    assert.equal(empty.status, 2);
    assert.equal(JSON.parse(empty.stdout).status, 'NOT CHECKED');

    assert.equal(runCli(['--bogus']).exitCode, 2);
    assert.equal(runCli(['--dir']).exitCode, 2);
    assert.equal(runCli(['--help']).exitCode, 0);

    for (const badArgs of [['--dir', '--json'], ['--bogus', '--json']]) {
      const res = runCli(badArgs);
      assert.equal(res.exitCode, 2, badArgs.join(' '));
      assert.equal(res.stderr, '', badArgs.join(' '));
      assert.equal(JSON.parse(res.stdout).status, 'NOT CHECKED', badArgs.join(' '));
    }

    fs.writeFileSync(path.join(cleanDir, 'app.service'), HARDENED_UNIT);
    const ok = execCli(['--dir', cleanDir, '--json']);
    assert.equal(ok.status, 0);
    const okJson = JSON.parse(ok.stdout);
    assert.equal(okJson.status, 'PASSED');
    assert.equal(okJson.passed, 1);

    fs.writeFileSync(path.join(badDir, 'weak.service'), WEAK_UNIT);
    const bad = execCli(['--dir', badDir, '--json']);
    assert.equal(bad.status, 1);
    const badJson = JSON.parse(bad.stdout);
    assert.equal(badJson.status, 'BLOCKED');
    const codes = new Set(badJson.units[0].violations.map((v) => v.code));
    assert.ok(codes.has('SYSTEMD_INLINE_ENV_SECRET'));
    assert.ok(codes.has('SYSTEMD_UNBOUNDED_CAPABILITIES'));
    assert.ok(codes.has('SYSTEMD_ROOT_USER'));
    assert.ok(!bad.stdout.includes('super-secret-value-123'), 'CLI must never echo secret values');
  });

  it('audits real repo infra/systemd directory honestly', () => {
    const res = execCli(['--dir', REPO_INFRA_SYSTEMD, '--json']);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout);
    assert.ok(report.total >= 5, `expected >= 5 units in infra/systemd, got ${report.total}`);
    const web = report.units.find((u) => u.unitName === 'gatetest-web.service');
    assert.ok(web && web.status === 'PASSED', JSON.stringify(web));
    const prepare = report.units.find((u) => u.unitName === 'gatetest-scan-prepare.service');
    assert.ok(prepare && prepare.status === 'BLOCKED', JSON.stringify(prepare));
  });
});

describe('GT-3.1 SystemdModule hardening integration', () => {
  it('control pair: hardened service has 0 hardening warnings; weak service fires non-blocking warnings without secret echo', async () => {
    const cleanChecks = await runSystemdModule({ 'infra/app.service': HARDENED_UNIT });
    const cleanHardening = cleanChecks.filter((c) => !c.passed && c.name.startsWith('systemd:hardening-'));
    assert.deepEqual(cleanHardening, []);

    const weakChecks = await runSystemdModule({ 'infra/weak.service': WEAK_UNIT });
    const weakHardening = weakChecks.filter((c) => !c.passed && c.name.startsWith('systemd:hardening-'));
    assert.ok(weakHardening.every((c) => c.severity === 'warning'), 'hardening findings must be non-blocking warnings');
    const names = new Set(weakHardening.map((c) => c.name));
    for (const expected of [
      'systemd:hardening-inline-env-secret:infra/weak.service',
      'systemd:hardening-unbounded-capabilities:infra/weak.service',
      'systemd:hardening-no-new-privileges:infra/weak.service',
      'systemd:hardening-protect-system:infra/weak.service',
      'systemd:hardening-private-tmp:infra/weak.service',
    ]) {
      assert.ok(names.has(expected), `expected ${expected} in ${[...names].join(', ')}`);
    }
    assert.ok(!JSON.stringify(weakChecks).includes('super-secret-value-123'), 'module must never echo secret values');
  });

  it('scopes sandbox-only warnings off oneshot/user units, keeps inline-secret/cap warnings, respects drop-ins, and records NOT CHECKED on malformed units', async () => {
    const oneshotClean = '[Unit]\nDescription=Job\n[Service]\nType=oneshot\nExecStart=/usr/bin/node /opt/job.js\n[Install]\nWantedBy=multi-user.target\n';
    const oneshotLeaky = `${oneshotClean.replace('[Install]', 'Environment=AUTH_TOKEN=leaked-tok-99\n[Install]')}`;
    const userClean = '[Unit]\nDescription=User\n[Service]\nExecStart=/usr/bin/node /opt/ui.js\nRestart=on-failure\n[Install]\nWantedBy=default.target\n';
    const dropinHarden = '[Service]\nNoNewPrivileges=yes\nPrivateTmp=yes\nProtectSystem=strict\nProtectHome=yes\nProtectKernelTunables=yes\nCapabilityBoundingSet=\nMemoryMax=512M\n';
    const baseSvc = '[Unit]\nDescription=Base\n[Service]\nType=simple\nUser=app\nExecStart=/usr/bin/node /opt/app.js\nRestart=on-failure\n[Install]\nWantedBy=multi-user.target\n';

    const checks = await runSystemdModule({
      'infra/job.service': oneshotClean,
      'infra/leaky-job.service': oneshotLeaky,
      'systemd/user/ui.service': userClean,
      'infra/dropin.service': baseSvc,
      'infra/dropin.service.d/20-harden.conf': dropinHarden,
      'infra/broken.service': '[Service\nUser=app\n',
    });
    const hardeningNames = checks.filter((c) => !c.passed && c.name.startsWith('systemd:hardening-')).map((c) => c.name);
    assert.deepEqual(hardeningNames, ['systemd:hardening-inline-env-secret:infra/leaky-job.service']);
    assert.ok(checks.some((c) => c.name === 'systemd:not-checked:infra/broken.service' && c.notChecked === true));
  });

  it('verifies real infra/systemd/gatetest-web.service via SystemdModule with zero hardening warnings', async () => {
    const realWeb = fs.readFileSync(path.join(REPO_INFRA_SYSTEMD, 'gatetest-web.service'), 'utf8');
    const checks = await runSystemdModule({ 'infra/systemd/gatetest-web.service': realWeb });
    const hardening = checks.filter((c) => !c.passed && c.name.startsWith('systemd:hardening-'));
    const errors = checks.filter((c) => !c.passed && c.severity === 'error');
    assert.deepEqual(hardening, []);
    assert.deepEqual(errors, []);
  });

  it('isolates per-file drop-in parsing and resolves effective Type/WantedBy from merged sections', async () => {
    const dropinHarden = '[Service]\nNoNewPrivileges=yes\nPrivateTmp=yes\nProtectSystem=strict\nProtectHome=yes\nProtectKernelTunables=yes\nCapabilityBoundingSet=\nMemoryMax=512M\n';
    const baseTrailingSlash = '[Unit]\nDescription=App\n[Service]\nType=simple\nUser=app\nExecStart=/usr/bin/node /opt/app.js\nRestart=on-failure\nEnvironment=FOO=bar \\';
    const oneshotBase = '[Unit]\nDescription=Job\n[Service]\nType=oneshot\nUser=app\nExecStart=/usr/bin/node /opt/job.js\n[Install]\nWantedBy=multi-user.target\n';
    const userBase = '[Unit]\nDescription=U\n[Service]\nType=simple\nUser=app\nExecStart=/usr/bin/node /opt/u.js\nRestart=on-failure\n[Install]\nWantedBy=default.target\n';
    const checks = await runSystemdModule({
      'infra/hdrless.service': HARDENED_UNIT,
      'infra/hdrless.service.d/10-bad.conf': 'NoNewPrivileges=yes\n',
      'infra/slash.service': baseTrailingSlash,
      'infra/slash.service.d/20-harden.conf': dropinHarden,
      'infra/promoted.service': oneshotBase,
      'infra/promoted.service.d/10-simple.conf': '[Service]\nType=simple\n',
      'infra/sys-override.service': userBase,
      'infra/sys-override.service.d/10-sys.conf': '[Install]\nWantedBy=\nWantedBy=multi-user.target\n',
    });
    assert.ok(checks.some((c) => c.name === 'systemd:not-checked:infra/hdrless.service' && c.notChecked === true));
    assert.ok(!checks.some((c) => c.name === 'systemd:valid:infra/hdrless.service'), 'NOT CHECKED unit must not emit systemd:valid');
    assert.deepEqual(checks.filter((c) => !c.passed && c.name.endsWith(':infra/slash.service') && c.name.startsWith('systemd:hardening-')), []);
    assert.ok(checks.some((c) => !c.passed && c.name === 'systemd:hardening-no-new-privileges:infra/promoted.service'));
    assert.ok(checks.some((c) => !c.passed && c.name === 'systemd:hardening-no-new-privileges:infra/sys-override.service'));
  });

  it('never swallows directives after backslash-space values (no re-serialization round-trip)', async () => {
    const secretAfterBs = `${HARDENED_UNIT.replace('Environment=NODE_ENV=production', 'Environment=FOO=bar\\ \nEnvironment=API_KEY=super-secret-leaked-999')}`;
    const capAfterBs = '[Unit]\nDescription=Job\n[Service]\nType=oneshot\nUser=app\nExecStart=/usr/bin/node /opt/j.js\nEnvironment=FOO=bar\\ \nCapabilityBoundingSet=CAP_SYS_ADMIN\n';
    const secAfterBs = HARDENED_UNIT.replace('Description=Hardened Web App', 'Description=App\\ ');
    const checks = await runSystemdModule({
      'infra/bs-secret.service': secretAfterBs,
      'infra/bs-cap.service': capAfterBs,
      'infra/bs-sec.service': secAfterBs,
    });
    assert.ok(checks.some((c) => !c.passed && c.name === 'systemd:hardening-inline-env-secret:infra/bs-secret.service'));
    assert.ok(!JSON.stringify(checks).includes('super-secret-leaked-999'), 'must not echo secret value');
    assert.ok(checks.some((c) => !c.passed && c.name === 'systemd:hardening-unbounded-capabilities:infra/bs-cap.service'));
    assert.ok(!checks.some((c) => c.name === 'systemd:not-checked:infra/bs-sec.service'));
    assert.deepEqual(checks.filter((c) => !c.passed && c.name.endsWith(':infra/bs-sec.service') && c.name.startsWith('systemd:hardening-')), []);
  });

  it('resists [__proto__] pollution and prototype-key directives (toString/constructor) in CLI and SystemdModule', async () => {
    const protoAttack = '[__proto__]\nNoNewPrivileges=yes\nPrivateTmp=yes\nProtectSystem=strict\n[Service]\nType=simple\nUser=app\nExecStart=/usr/bin/node /opt/a.js\nRestart=on-failure\ntoString=foo\nconstructor=bar\n';
    const checks = await runSystemdModule({ 'infra/proto.service': protoAttack });
    assert.equal(({}).NoNewPrivileges, undefined, 'Object.prototype must never be polluted');
    assert.ok(checks.some((c) => !c.passed && c.name === 'systemd:hardening-no-new-privileges:infra/proto.service'));
    const dir = makeTempDir('gt-3-1-proto-cli-');
    fs.writeFileSync(path.join(dir, 'proto.service'), protoAttack);
    const cli = runCli(['--dir', dir, '--json']);
    assert.equal(cli.exitCode, 1);
    assert.equal(({}).NoNewPrivileges, undefined);
    assert.ok(JSON.parse(cli.stdout).units[0].violations.some((v) => v.code === 'SYSTEMD_NO_NEW_PRIVILEGES'));
  });
});
