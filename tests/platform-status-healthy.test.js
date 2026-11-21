'use strict';

/**
 * AUDIT-4 (D): /api/platform-status `healthy` is derived, never a constant.
 *
 * Production 2026-11-11: `healthy: true` while /api/health/deep said degraded
 * (queue, ai) and backups.status was `failed` with no success ever. The sibling
 * platforms' cards and the estate smoke probe read `healthy`. The rule is theirs:
 * only a fully ok verdict is healthy; "cannot tell" is not.
 *
 * Also pins what the DEPLOY path reads from this document, because an honest
 * `false` must not turn every deploy into a failed deploy: it reads `commit`
 * (and an HTTP 200 smoke on other routes), never `healthy`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { makeTempDir } = require('./helpers/tmp-dir');
const { computePlatformHealth, HEALTH_REASONS, HEALTH_NOTES } = require('../website/app/lib/platform-health.js');

const ok = { status: 'ok' };
const checks = (o = {}) => ({ checks: { db: ok, queue: ok, ai: ok, mail: ok, runtime: ok, ...o } });

describe('the ai check: a quiet day is unverified, not unhealthy', () => {
  const run = (ai, extra = {}) => computePlatformHealth({ verdict: checks({ ai: { status: ai }, ...extra }), backups: { status: 'ok' } });
  it('ai unknown (no call in the window): still healthy, with the informational note and no reason', () => {
    assert.deepEqual(run('unknown'), { healthy: true, healthReasons: [], healthNotes: ['ai_unverified'] });
  });
  it('ai not-checked (the deep verdict third state): same as unknown, healthy with the note', () => {
    assert.deepEqual(run('not-checked'), { healthy: true, healthReasons: [], healthNotes: ['ai_unverified'] });
  });
  it('ai ok: healthy, no notes', () => {
    assert.deepEqual(run('ok'), { healthy: true, healthReasons: [], healthNotes: [] });
  });
  it('ai failing (down, degraded, not-configured, missing): false with its reason, and no note', () => {
    for (const s of ['down', 'degraded', 'not-configured']) {
      assert.deepEqual(run(s), { healthy: false, healthReasons: ['deep_ai_not_ok'], healthNotes: [] }, s);
    }
    assert.deepEqual(computePlatformHealth({ verdict: { checks: { db: ok, queue: ok } }, backups: { status: 'ok' } }).healthReasons, ['deep_ai_not_ok']);
  });
  it('queue and db keep the strict rule: unknown is not healthy; ai unknown beside them adds only the note', () => {
    for (const name of ['db', 'queue']) {
      const r = run('unknown', { [name]: { status: 'unknown' } });
      assert.equal(r.healthy, false, name);
      assert.deepEqual(r.healthReasons, [`deep_${name}_not_ok`]);
      assert.deepEqual(r.healthNotes, ['ai_unverified']);
    }
  });
  it('backups keep the strict rule with ai unknown', () => {
    const r = computePlatformHealth({ verdict: checks({ ai: { status: 'unknown' } }), backups: { status: 'not_checked' } });
    assert.deepEqual(r, { healthy: false, healthReasons: ['backups_not_checked'], healthNotes: ['ai_unverified'] });
  });
  it('notes are a fixed list and never appear as reasons', () => {
    assert.deepEqual(HEALTH_NOTES, ['ai_unverified']);
    assert.ok(!HEALTH_REASONS.includes('ai_unverified'));
  });
});

describe('computePlatformHealth', () => {
  it('healthy only when db, queue and ai are ok AND the backups are ok', () => {
    assert.deepEqual(computePlatformHealth({ verdict: checks(), backups: { status: 'ok' } }), { healthy: true, healthReasons: [], healthNotes: [] });
  });
  it('production 2026-11-11: queue degraded, ai unknown, backups failed: false, with all three codes', () => {
    const r = computePlatformHealth({ verdict: checks({ queue: { status: 'degraded' }, ai: { status: 'unknown' } }), backups: { status: 'failed' } });
    assert.equal(r.healthy, false);
    assert.deepEqual(r.healthReasons, ['deep_queue_not_ok', 'backups_failed']);
    assert.deepEqual(r.healthNotes, ['ai_unverified']);
  });
  it('each required check alone, each backup state alone: false with its own code (a control for every one)', () => {
    for (const name of ['db', 'queue', 'ai']) {
      for (const status of ['degraded', 'down', 'unknown', 'not-configured']) {
        if (name === 'ai' && status === 'unknown') continue; // informational: see the ai describe above
        assert.deepEqual(computePlatformHealth({ verdict: checks({ [name]: { status } }), backups: { status: 'ok' } }).healthReasons, [`deep_${name}_not_ok`], `${name} ${status}`);
      }
    }
    for (const [state, code] of [['failed', 'backups_failed'], ['stale', 'backups_stale'], ['not_checked', 'backups_not_checked'], ['degraded', 'backups_degraded'], ['weird', 'backups_unreadable'], [undefined, 'backups_unreadable']]) {
      assert.deepEqual(computePlatformHealth({ verdict: checks(), backups: { status: state } }).healthReasons, [code], String(state));
    }
  });
  it('an optional check that is down does not make it unhealthy', () => {
    assert.equal(computePlatformHealth({ verdict: checks({ mail: { status: 'down' }, runtime: { status: 'down' } }), backups: { status: 'ok' } }).healthy, true);
  });
  it('no verdict, a missing check, or garbage is "cannot tell": not healthy', () => {
    for (const verdict of [null, undefined, {}, { checks: null }, { checks: { db: ok } }]) {
      assert.equal(computePlatformHealth({ verdict, backups: { status: 'ok' } }).healthy, false);
    }
    assert.deepEqual(computePlatformHealth({ verdict: null, backups: { status: 'ok' } }).healthReasons, ['deep_health_unreadable']);
    assert.equal(computePlatformHealth(undefined).healthy, false);
  });
  it('every code it can emit is in the fixed list: no free text', () => {
    const seen = new Set();
    for (const s of ['failed', 'stale', 'not_checked', 'degraded', 'x']) {
      for (const v of [null, checks({ db: { status: 'down' }, queue: { status: 'down' }, ai: { status: 'down' } })]) {
        computePlatformHealth({ verdict: v, backups: { status: s } }).healthReasons.forEach((c) => seen.add(c));
      }
    }
    for (const c of seen) assert.ok(HEALTH_REASONS.includes(c), c);
  });
});

describe('the route', () => {
  function route({ required, backups, throws = false }) {
    const compose = require('../website/app/lib/health-composite.js').composeHealth;
    return loadTsRoute('app/api/platform-status/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, init }) } },
      '@/app/lib/platform-siblings': { siblingUrlMap: () => ({}) },
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/tallrig-push-event-store': { lastTallrigDeploy: () => null },
      '@/app/lib/pull-deploy-status': { readLastPullDeploy: () => ({ result: 'up-to-date' }) },
      '@/app/lib/engine-build': { buildStamp: () => ({ version: '1.63.0', commit: 'a'.repeat(40), builtAt: 'now' }) },
      '@/app/lib/backup-status': { readBackupStatus: () => backups },
      '@/app/lib/db-health': { readOldestTransactionAge: async () => ({ checked: true }) },
      '@/app/lib/migrate/status': { readSchemaStatus: async () => ({ status: 'current' }) },
      '@/app/lib/migrate/adapter': { fromSql: () => ({}) },
      // ADR-015 section 8.4: the console migrations beside `schema` (read-only, never throws).
      '@/app/lib/control/migrate': { readConsoleSchemaStatus: async () => ({ status: 'current', applied: 1, latest: '0001_control_audit.sql' }) },
      '@/app/lib/platform-health': require('../website/app/lib/platform-health.js'),
      '@/app/lib/health-deep': {
        getRequiredCheckResults: async () => { if (throws) throw new Error('cache layer down'); return required; },
        composeHealth: compose,
      },
    }).GET();
  }
  const READING = (s) => ({ status: s, latencyMs: 1, reason: 'x' });

  it('production: deep degraded and backups failed: healthy false, reasons named, the shape intact', async () => {
    const { body, init } = await route({ required: { db: READING('ok'), queue: READING('degraded'), ai: READING('unknown') }, backups: { status: 'failed', reason: 'never ran', lastOkAt: null } });
    assert.equal(body.healthy, false);
    assert.deepEqual(body.healthReasons, ['deep_queue_not_ok', 'backups_failed']);
    assert.deepEqual(body.healthNotes, ['ai_unverified']);
    for (const key of ['product', 'version', 'commit', 'builtAt', 'timestamp', 'siblings', 'lastTallrigDeploy', 'lastPullDeploy', 'backups', 'database', 'schema', 'consoleSchema']) {
      assert.ok(key in body, `the response keeps ${key}`);
    }
    assert.equal(body.commit, 'a'.repeat(40));
    assert.equal(init.headers['access-control-allow-origin'], '*');
  });
  it('control: everything ok: healthy true, no reasons', async () => {
    const { body } = await route({ required: { db: READING('ok'), queue: READING('ok'), ai: READING('ok') }, backups: { status: 'ok' } });
    assert.equal(body.healthy, true);
    assert.deepEqual(body.healthReasons, []);
    assert.deepEqual(body.healthNotes, []);
  });
  it('the readings cannot be made: not healthy, never a 500', async () => {
    const { body } = await route({ throws: true, backups: { status: 'ok' } });
    assert.equal(body.healthy, false);
    assert.deepEqual(body.healthReasons, ['deep_health_unreadable']);
    assert.ok(Array.isArray(body.healthNotes));
  });
});

describe('the DEPLOY path never reads `healthy` (an honest false must not fail a deploy); monitors do, by design', () => {
  const BODY_UNHEALTHY = JSON.stringify({
    product: 'gatetest', version: '1.63.0', commit: 'f'.repeat(40), builtAt: 'x', healthy: false,
    healthReasons: ['deep_queue_not_ok', 'backups_failed'], timestamp: 'x', backups: { status: 'failed' },
  });
  const dir = makeTempDir('gt-ps-healthy-');
  fs.writeFileSync(path.join(dir, 'curl'), `#!/usr/bin/env bash\nprintf '%s' '${BODY_UNHEALTHY}'\n`, { mode: 0o755 });
  const run = (script) => spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HEALTH_URL: 'http://x/api/platform-status' } });
  const fn = (file, name) => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', file), 'utf8');
    const m = src.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'));
    assert.ok(m, `${file} defines ${name}`);
    return m[0];
  };

  it('deploy-on-box.sh and pull-deploy.sh read the commit from an unhealthy document, and exit 0', () => {
    for (const file of ['deploy-on-box.sh', 'pull-deploy.sh']) {
      const r = run(`${fn(file, 'served_commit')}\nserved_commit`);
      assert.equal(r.status, 0, `${file}: ${r.stderr}`);
      assert.equal(r.stdout, 'f'.repeat(40), `${file} reads the top-level commit`);
    }
  });
  it('blue-green-restart.sh and secrets-apply.sh read the same commit', () => {
    const bg = run(`${fn('blue-green-restart.sh', 'extract_commit')}\nextract_commit "$(curl -s x)"`);
    assert.equal(bg.stdout.trim(), 'f'.repeat(40));
    const sa = spawnSync('bash', ['-c', `BODY="$(curl -s x)"; printf '%s' "$BODY" | sed -n 's/.*"commit":"\\([0-9a-f]\\{7,40\\}\\)".*/\\1/p' | head -n 1`], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(sa.stdout.trim(), 'f'.repeat(40));
  });
  // Read-only scan of the tree. Comments are dropped, so prose about "healthy" is not a read.
  const READS_HEALTHY = /["']healthy["']|\.healthy\b|\bhealthy:\s*(true|false)|payload\.healthy/;
  const scanFor = (roots) => {
    const hits = [];
    const walk = (p) => {
      const abs = path.join(ROOT, p);
      if (!fs.existsSync(abs)) return;
      if (fs.statSync(abs).isDirectory()) { for (const f of fs.readdirSync(abs)) walk(path.join(p, f)); return; }
      const code = fs.readFileSync(abs, 'utf8').split('\n').filter((l) => !/^\s*(#|\/\/|\*)/.test(l)).join('\n');
      if (READS_HEALTHY.test(code)) hits.push(p);
    };
    roots.forEach(walk);
    return hits;
  };

  // DEPLOY path: decides whether a build is serving. Must never read `healthy`.
  const DEPLOY_PATH = ['scripts/deploy', 'scripts/new-box', 'infra', '.github/workflows/deploy-box.yml'];
  // MONITORS: read `healthy` by design (a red status card or a red smoke unit is their job).
  const MONITORS = ['integrations/smoke/empire-smoke.js'];

  it('DEPLOY path: no deploy script, unit or workflow reads the `healthy` field of this document', () => {
    assert.deepEqual(scanFor(DEPLOY_PATH), [], 'a deploy-path file reads `healthy`');
    // positive control for the scan: it does see the commit read
    assert.match(fs.readFileSync(path.join(ROOT, 'scripts/deploy/deploy-on-box.sh'), 'utf8'), /commit\\":\\"/);
  });

  it('MONITORS read `healthy` by design: the estate smoke probe (integrations/, read-only here) does, so an honest false turns IT red, never a deploy', () => {
    assert.deepEqual(scanFor(MONITORS), MONITORS, 'the scan must see the smoke probe read healthy (positive control for the deploy-path scan above)');
    const workflow = fs.readFileSync(path.join(ROOT, '.gluecron/workflows/estate-probe.yml'), 'utf8');
    assert.match(workflow, /integrations\/smoke\/empire-smoke\.js/, 'the estate-probe workflow runs that probe (the box-161 systemd wrapper is retired); it is a monitor, not a deploy step');
    assert.deepEqual(scanFor(['.gluecron/workflows/estate-probe.yml']), [], 'the estate-probe workflow only runs the probe');
  });
});

describe('invariant: a false verdict always names its reason (Doctrine 1/6)', () => {
  const states = ['ok', 'degraded', 'down', 'unknown', 'not-configured', 'weird', undefined];
  const backupStates = ['ok', 'failed', 'stale', 'not_checked', 'degraded', 'weird', undefined];
  const verdicts = [null, undefined, {}, { checks: null }, { checks: {} }];
  const st = (s) => (s === undefined ? undefined : { status: s });
  for (const db of states) for (const queue of states) for (const ai of states) {
    verdicts.push({ checks: { db: st(db), queue: st(queue), ai: st(ai) } });
  }
  it('every combination the route can produce: healthy is false exactly when healthReasons is non-empty', () => {
    let falses = 0;
    for (const verdict of verdicts) for (const b of backupStates) {
      const r = computePlatformHealth({ verdict, backups: st(b) || null });
      assert.equal(r.healthy, r.healthReasons.length === 0, JSON.stringify({ verdict, b }));
      if (!r.healthy) falses++;
      for (const code of r.healthReasons) assert.ok(HEALTH_REASONS.includes(code), code);
      for (const code of r.healthNotes) assert.ok(HEALTH_NOTES.includes(code), code);
    }
    assert.ok(falses > 100, 'positive control: the sweep did reach many false verdicts');
  });
  it('control pair: ai unknown alone is healthy with the note only; ai down alone is false with its reason', () => {
    const run = (ai) => computePlatformHealth({ verdict: checks({ ai: { status: ai } }), backups: { status: 'ok' } });
    assert.deepEqual(run('unknown'), { healthy: true, healthReasons: [], healthNotes: ['ai_unverified'] });
    assert.deepEqual(run('down'), { healthy: false, healthReasons: ['deep_ai_not_ok'], healthNotes: [] });
  });
});
