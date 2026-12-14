'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('assert/strict');
const {
  RETENTION_POLICY, SCAN_QUEUE_MIN_DAYS, MERJAX_SUPERSEDE_LOOKBACK_DAYS, planRetentionPurge,
} = require('../website/app/lib/retention-policy');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// Every unbounded table named in plan row GT-4.1 (and the tables the purge CLI covers).
const NAMED_TABLES = [
  'scan_queue', 'usage_events', 'api_calls', 'scan_findings', 'heal_history',
  'support_messages', 'auth_tokens', 'scans', 'admin_sessions', 'audit_log',
];

describe('GT-4.1 scan_queue floor pinned to the Merjax lookback', () => {
  it('the lookback constant is 7 days and the floor is lookback + 1', () => {
    assert.equal(MERJAX_SUPERSEDE_LOOKBACK_DAYS, 7);
    assert.equal(SCAN_QUEUE_MIN_DAYS, MERJAX_SUPERSEDE_LOOKBACK_DAYS + 1);
    const tickSrc = read('website/app/lib/maintenance-tick.js');
    assert.doesNotMatch(tickSrc, /const MERJAX_SUPERSEDE_LOOKBACK_DAYS\s*=/, 'maintenance-tick must import MERJAX_SUPERSEDE_LOOKBACK_DAYS from retention-policy');
    assert.equal(require('../website/app/lib/maintenance-tick').MERJAX_SUPERSEDE_LOOKBACK_DAYS, MERJAX_SUPERSEDE_LOOKBACK_DAYS);
  });

  it('every scan_queue window is at or above the floor', () => {
    const rules = Object.values(RETENTION_POLICY).filter((r) => r.table === 'scan_queue');
    assert.ok(rules.length > 0);
    for (const r of rules) {
      assert.ok(r.days >= SCAN_QUEUE_MIN_DAYS && r.minDays >= SCAN_QUEUE_MIN_DAYS);
    }
  });

  it('control: a 7-day scan_queue window is BLOCKED by the planner; 8 days passes', () => {
    const mk = (days) => ({ q: { table: 'scan_queue', idColumn: 'id', timestampColumn: 'completed_at', days, minDays: 1 } });
    const short = planRetentionPurge({ policy: mk(7), now: '2026-01-15T00:00:00.000Z' });
    assert.equal(short.status, 'BLOCKED');
    const ok = planRetentionPurge({ policy: mk(8), now: '2026-01-15T00:00:00.000Z' });
    assert.equal(ok.status, 'PASSED');
  });

  it('control: loading the module with a short scan_queue window throws', () => {
    const file = require.resolve('../website/app/lib/retention-policy');
    const orig = fs.readFileSync(file, 'utf8');
    const Module = require('node:module');
    for (const bad of ['days: 7, minDays: 1', 'days: NaN, minDays: SCAN_QUEUE_MIN_DAYS', 'days: undefined, minDays: SCAN_QUEUE_MIN_DAYS', 'days: 14, minDays: NaN', 'days: 14, minDays: undefined']) {
      const src = orig.replace('days: 14, minDays: SCAN_QUEUE_MIN_DAYS', bad);
      assert.notEqual(src, orig);
      const m = new Module(file, module);
      m.filename = file;
      m.paths = Module._nodeModulePaths(path.dirname(file));
      assert.throws(() => m._compile(src, file), /scan_queue floor/, `expected load-time throw for ${bad}`);
    }
  });
});

describe('GT-4.1 every named table has a window in the one definition', () => {
  for (const table of NAMED_TABLES) {
    it(`${table} has a retention window`, () => {
      const rules = Object.values(RETENTION_POLICY).filter((r) => r.table === table);
      assert.ok(rules.length > 0, `${table} missing from RETENTION_POLICY`);
      for (const r of rules) assert.ok(Number.isInteger(r.days) && r.days > 0);
    });
  }
});

describe('GT-4.1 systemd timer is installed and wired', () => {
  const svc = read('scripts/deploy/systemd/gatetest-retention.service');
  const timer = read('scripts/deploy/systemd/gatetest-retention.timer');

  it('service runs the live purge script as a oneshot and never reads the secrets vault', () => {
    assert.match(svc, /Type=oneshot/);
    assert.match(svc, /scripts\/ops\/run-retention-purge\.js --live/);
    assert.match(svc, /InaccessiblePaths=-\/var\/lib\/gatetest\/unit-env/);
    assert.match(svc, /InaccessiblePaths=-\/etc\/gatetest/);
    assert.match(svc, /^CapabilityBoundingSet=$/m);
    assert.match(svc, /^AmbientCapabilities=$/m);
    assert.match(svc, /SystemCallFilter=@system-service/);
    assert.match(svc, /SystemCallFilter=~@privileged/);
    assert.ok(fs.existsSync(path.join(root, 'scripts/ops/run-retention-purge.js')));
  });

  it('timer is daily, persistent, and points at the service', () => {
    assert.match(timer, /OnCalendar=\*-\*-\* \d\d:\d\d:00/);
    assert.match(timer, /Persistent=true/);
    assert.match(timer, /Unit=gatetest-retention\.service/);
    assert.match(timer, /WantedBy=timers\.target/);
  });

  it('bootstrap installs the unit pair and the README enable line lists the timer', () => {
    const boot = read('scripts/new-box/bootstrap.sh');
    const loop = /for u in ([^;]+); do/.exec(boot.split('\n').filter((l) => l.startsWith('for u in tick'))[0] || '');
    assert.ok(loop && loop[1].split(/\s+/).includes('retention'));
    assert.match(read('scripts/deploy/systemd/README.md'), /enable --now[^\n]*gatetest-retention\.timer/);
  });
});

describe('GT-4.1 built means on', () => {
  it('bootstrap.sh enables gatetest-retention.timer, not only copies its unit', () => {
    assert.match(read('scripts/new-box/bootstrap.sh'), /^systemctl enable --now [^\n]*gatetest-retention\.timer/m);
  });
});
