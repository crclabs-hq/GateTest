'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');
const {
  parseSystemdUnit,
  auditSystemdUnitHardening,
  auditRepoSystemdUnits,
} = require('../src/core/systemd-unit-hardening');

const HARDENED_UNIT = [
  '[Unit]',
  '# Hardened web service',
  '; Secondary comment syntax',
  'Description=Sample App \\',
  '  Hardened Service',
  '',
  '[Service]',
  'Type=simple',
  'User=appuser',
  'Group=appuser',
  'EnvironmentFile=/etc/app/prod.env',
  'Environment=NODE_ENV=production',
  'Environment=APP_PUBLIC_KEY=ed25519-pub-abc',
  'ExecStart=/usr/bin/node /opt/app/server.js',
  'Restart=on-failure',
  'NoNewPrivileges=yes',
  'PrivateTmp=yes',
  'ProtectSystem=strict',
  'ReadWritePaths=/var/lib/app',
  'ReadWritePaths=/var/cache/app',
  'ProtectHome=yes',
  'ProtectKernelTunables=yes',
  'CapabilityBoundingSet=',
  'MemoryMax=1536M',
].join('\n');

const codesOf = (res) => res.violations.map((v) => v.code);

describe('parseSystemdUnit', () => {
  it('parses comments, continuations, repeated keys, and empty assignments', () => {
    const parsed = parseSystemdUnit(HARDENED_UNIT);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.reason, null);
    assert.equal(parsed.sections.Unit.Description[0], 'Sample App Hardened Service');
    assert.deepEqual(parsed.sections.Service.ReadWritePaths, ['/var/lib/app', '/var/cache/app']);
    assert.deepEqual(parsed.sections.Service.Environment, ['NODE_ENV=production', 'APP_PUBLIC_KEY=ed25519-pub-abc']);
    assert.deepEqual(parsed.sections.Service.CapabilityBoundingSet, ['']);
  });

  it('rejects empty, non-string, and malformed unit inputs honestly', () => {
    assert.equal(parseSystemdUnit('').ok, false);
    assert.equal(parseSystemdUnit(null).ok, false);
    assert.equal(parseSystemdUnit('# only comments\n; nothing else').reason, 'no-sections-found');
    assert.equal(parseSystemdUnit('User=appuser\n[Service]\nType=simple').reason, 'directive-outside-section');
    assert.equal(parseSystemdUnit('[Service\nUser=appuser').reason, 'malformed-section-header');
    assert.equal(parseSystemdUnit('[Service]\nNotADirective').reason, 'malformed-directive');
  });
});

describe('auditSystemdUnitHardening: control pairs', () => {
  it('PASSES a fully hardened non-root service unit', () => {
    const res = auditSystemdUnitHardening('sample.service', HARDENED_UNIT);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.user, 'appuser');
    assert.deepEqual(res.violations, []);
  });

  it('supports valid strict alternatives (ProtectSystem=full, read-only home, oneshot, TemporaryFileSystem=/:ro)', () => {
    const fullUnit = HARDENED_UNIT
      .replace('ProtectSystem=strict', 'ProtectSystem=full')
      .replace('ProtectHome=yes', 'ProtectHome=read-only')
      .replace('CapabilityBoundingSet=', 'CapabilityBoundingSet=CAP_NET_BIND_SERVICE');
    assert.equal(auditSystemdUnitHardening('full.service', fullUnit).status, 'PASSED');
    assert.equal(auditSystemdUnitHardening('full.service', fullUnit, { requireStrictProtectSystem: true }).status, 'BLOCKED');

    const oneshotAllowlist = HARDENED_UNIT
      .replace('Type=simple', 'Type=oneshot')
      .replace('Restart=on-failure\n', '')
      .replace('ProtectSystem=strict', 'TemporaryFileSystem=/:ro');
    assert.equal(auditSystemdUnitHardening('oneshot.service', oneshotAllowlist).status, 'PASSED');
  });

  it('BLOCKS missing User=, User=root, and User=0', () => {
    const noUser = HARDENED_UNIT.replace('User=appuser\n', '');
    const rootUser = HARDENED_UNIT.replace('User=appuser', 'User=root');
    const uidZero = HARDENED_UNIT.replace('User=appuser', 'User=0');
    assert.ok(codesOf(auditSystemdUnitHardening('a.service', noUser)).includes('SYSTEMD_MISSING_USER'));
    assert.ok(codesOf(auditSystemdUnitHardening('b.service', rootUser)).includes('SYSTEMD_ROOT_USER'));
    assert.ok(codesOf(auditSystemdUnitHardening('c.service', uidZero)).includes('SYSTEMD_ROOT_USER'));
  });

  it('BLOCKS missing or weakened sandboxing, capabilities, memory cap, and restart policy', () => {
    const weak = [
      '[Service]',
      'User=appuser',
      'NoNewPrivileges=no',
      'PrivateTmp=false',
      'ProtectSystem=yes',
      'ProtectHome=no',
      'ProtectKernelTunables=no',
      'CapabilityBoundingSet=CAP_SYS_ADMIN',
      'MemoryMax=infinity',
      'Restart=no',
    ].join('\n');
    const res = auditSystemdUnitHardening('weak.service', weak);
    assert.equal(res.status, 'BLOCKED');
    const codes = new Set(codesOf(res));
    for (const expected of [
      'SYSTEMD_NO_NEW_PRIVILEGES', 'SYSTEMD_PRIVATE_TMP', 'SYSTEMD_PROTECT_SYSTEM',
      'SYSTEMD_PROTECT_HOME', 'SYSTEMD_PROTECT_KERNEL_TUNABLES',
      'SYSTEMD_UNBOUNDED_CAPABILITIES', 'SYSTEMD_MEMORY_MAX', 'SYSTEMD_RESTART_POLICY',
    ]) {
      assert.ok(codes.has(expected), `expected ${expected} in ${[...codes].join(', ')}`);
    }
  });

  it('BLOCKS inline secrets in Environment= without leaking secret values', () => {
    const secretVal = 'super-sensitive-val-999';
    const leaky = [
      HARDENED_UNIT,
      `Environment=APP_SECRET=${secretVal}`,
      'Environment="LOG_LEVEL=info" "SIGNING_KEY=rawkeyval"',
      'Environment=DATABASE_URL=postgres://app:dbpass@127.0.0.1:5432/prod',
      'Environment=CACHE_URL=redis://:cachepass@127.0.0.1:6379/0',
    ].join('\n');
    const res = auditSystemdUnitHardening('leaky.service', leaky);
    assert.equal(res.status, 'BLOCKED');
    const secretViolations = res.violations.filter((v) => v.code === 'SYSTEMD_INLINE_ENV_SECRET');
    assert.equal(secretViolations.length, 4);
    assert.ok(!JSON.stringify(res.violations).includes(secretVal), 'violation message must not echo secret value');
  });

  it('returns NOT CHECKED for missing, malformed, or non-service units', () => {
    assert.equal(auditSystemdUnitHardening('empty.service', '').status, 'NOT CHECKED');
    assert.equal(auditSystemdUnitHardening('bad.service', '[Service\nUser=x').status, 'NOT CHECKED');
    const timer = '[Unit]\nDescription=Nightly\n[Timer]\nOnCalendar=daily\n';
    const timerRes = auditSystemdUnitHardening('nightly.timer', timer);
    assert.equal(timerRes.status, 'NOT CHECKED');
    assert.equal(timerRes.reason, 'no-service-section');
  });
});

describe('auditRepoSystemdUnits', () => {
  it('returns NOT CHECKED on missing or empty directory and PASSED/BLOCKED accurately on temp dirs', () => {
    const dir = makeTempDir('gt-systemd-');
    assert.equal(auditRepoSystemdUnits(path.join(dir, 'does-not-exist')).status, 'NOT CHECKED');
    assert.equal(auditRepoSystemdUnits(dir).status, 'NOT CHECKED');

    fs.writeFileSync(path.join(dir, 'app.service'), HARDENED_UNIT);
    fs.writeFileSync(path.join(dir, 'app.timer'), '[Unit]\n[Timer]\nOnCalendar=daily\n');
    const clean = auditRepoSystemdUnits(dir);
    assert.equal(clean.status, 'PASSED');
    assert.equal(clean.total, 1);
    assert.equal(clean.passed, 1);

    fs.writeFileSync(path.join(dir, 'root.service'), HARDENED_UNIT.replace('User=appuser', 'User=root'));
    const mixed = auditRepoSystemdUnits(dir);
    assert.equal(mixed.status, 'BLOCKED');
    assert.equal(mixed.total, 2);
    assert.equal(mixed.passed, 1);
    assert.equal(mixed.blocked, 1);
  });

  it('audits real repository infra/systemd/ units honestly', () => {
    const repoUnitsDir = path.join(__dirname, '..', 'infra', 'systemd');
    const report = auditRepoSystemdUnits(repoUnitsDir);
    assert.ok(report.total >= 5, `expected real .service units in infra/systemd, got ${report.total}`);
    const web = report.units.find((u) => u.unitName === 'gatetest-web.service');
    assert.ok(web, 'gatetest-web.service must be audited');
    assert.equal(web.status, 'PASSED', JSON.stringify(web.violations));
    assert.equal(web.user, 'gatetest');
    const worker = report.units.find((u) => u.unitName === 'gatetest-scan-worker.service');
    assert.ok(worker && worker.status === 'PASSED', JSON.stringify(worker));
    const prepare = report.units.find((u) => u.unitName === 'gatetest-scan-prepare.service');
    assert.ok(prepare && prepare.status === 'BLOCKED', 'root prepare unit must be reported honestly as BLOCKED');
  });
});
