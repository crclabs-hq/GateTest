'use strict';
/**
 * GT-F.92: the Marketplace preflight compares EVERY scope the code declares, at
 * the level it declares, with the live App. It used to build a write-only list
 * (`writeScopes()`) and test `=== 'write'`, so a missing READ scope was never
 * caught. After D-AR that scope is Actions: Read.
 *
 * The live App's `permissions` object is injected: nothing here calls GitHub
 * and nothing shells out to `gh`. Control pairs throughout: the real shortfall
 * fires, and the grant that must stay quiet (exact level, or write standing in
 * for read) does.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { APP_PERMISSIONS, writeScopes, satisfies } = require('../src/core/github-app-permissions.js');
const { appPermissionRecords } = require('../scripts/marketplace-preflight.js');

const PREFLIGHT = path.join(__dirname, '..', 'scripts', 'marketplace-preflight.js');

/** A live App holding exactly what the code declares. */
function fullGrant() {
  return Object.fromEntries(APP_PERMISSIONS.map((p) => [p.key, p.level]));
}
const blockers = (recs) => recs.filter((r) => r.level === 'BLOCKER');
const warns = (recs) => recs.filter((r) => r.level === 'WARN');

describe('preflight app-permission audit: every declared scope and level', () => {
  it('positive control: the old write-only list could not see Actions: Read at all', () => {
    const actions = APP_PERMISSIONS.find((p) => p.key === 'actions');
    assert.ok(actions, 'actions must be a declared scope (D-AR)');
    assert.equal(actions.level, 'read');
    assert.ok(!writeScopes().includes('actions'), 'the old input list never contained a read scope');
    assert.ok(APP_PERMISSIONS.some((p) => p.level === 'read'), 'the loop below must exercise read scopes');
  });

  it('control: an App holding exactly the declared grant has no blocker and no warning', () => {
    const recs = appPermissionRecords(fullGrant());
    assert.deepEqual(blockers(recs), []);
    assert.deepEqual(warns(recs), []);
    assert.equal(recs.filter((r) => r.level === 'OK').length, APP_PERMISSIONS.length);
  });

  for (const perm of APP_PERMISSIONS) {
    it(`a missing ${perm.key}:${perm.level} is a BLOCKER that names the endpoints forcing it`, () => {
      const held = fullGrant();
      delete held[perm.key];
      const bl = blockers(appPermissionRecords(held));
      assert.equal(bl.length, 1, `exactly the one missing scope must block, got ${JSON.stringify(bl)}`);
      assert.match(bl[0].name, new RegExp(`missing ${perm.key}:${perm.level}`));
      assert.match(bl[0].detail, new RegExp(perm.endpoints[0].replace(/[{}$()|[\]\\^.*+?]/g, '\\$&')));
    });
  }

  it('Actions: Read missing is caught specifically (the scope D-AR made load-bearing)', () => {
    const held = fullGrant();
    delete held.actions;
    const bl = blockers(appPermissionRecords(held));
    assert.equal(bl.length, 1);
    assert.match(bl[0].name, /missing actions:read$/);
  });

  it('control: write satisfies a declared read (actions:write is not a blocker)', () => {
    const held = { ...fullGrant(), actions: 'write' };
    const recs = appPermissionRecords(held);
    assert.deepEqual(blockers(recs), []);
    assert.ok(recs.some((r) => /^actions:read granted \(as write\)$/.test(r.name)));
  });

  it('read does NOT satisfy a declared write: contents:read blocks and says what it holds', () => {
    assert.equal(satisfies('read', 'write'), false, 'the one definition says read < write');
    const bl = blockers(appPermissionRecords({ ...fullGrant(), contents: 'read' }));
    assert.equal(bl.length, 1);
    assert.match(bl[0].name, /missing contents:write \(holds only read\)/);
  });

  it('a null or non-object permissions value blocks every declared scope, never passes', () => {
    for (const bad of [null, undefined, 'write', 42]) {
      assert.equal(blockers(appPermissionRecords(bad)).length, APP_PERMISSIONS.length, String(bad));
    }
  });

  it('control: an over-grant (checks:write) warns and does not block', () => {
    const recs = appPermissionRecords({ ...fullGrant(), checks: 'write' });
    assert.deepEqual(blockers(recs), []);
    assert.equal(warns(recs).length, 1);
    assert.match(warns(recs)[0].name, /holds checks:write that no shipped code needs/);
  });

  it('works against an injected declaration, so the comparison is not tied to the live table', () => {
    const declared = [{ key: 'foo', level: 'read', endpoints: ['GET /foo'] }];
    assert.deepEqual(blockers(appPermissionRecords({ foo: 'read' }, declared)), []);
    assert.equal(blockers(appPermissionRecords({}, declared)).length, 1);
  });
});

describe('preflight wiring', () => {
  const src = fs.readFileSync(PREFLIGHT, 'utf8');

  it('checkAppPermissions delegates to appPermissionRecords and no longer tests one level by hand', () => {
    assert.match(src, /appPermissionRecords\(app\.permissions\)/);
    assert.doesNotMatch(src, /permissions\[perm\]\s*===\s*'write'/);
    assert.doesNotMatch(src, /REQUIRED_APP_PERMS/);
  });

  it('reuses satisfies from the one definition rather than comparing levels itself', () => {
    assert.match(src, /satisfies[\s\S]*require\('\.\.\/src\/core\/github-app-permissions\.js'\)/);
    assert.doesNotMatch(src, /LEVEL_RANK/);
  });

  it('requiring the script runs nothing (no network, no process.exit)', () => {
    assert.match(src, /if \(require\.main === module\)/);
  });
});

describe('preflight honesty: what could not be asked is NOT CHECKED, never a pass (GT-F.48)', () => {
  const { spawnSync } = require('node:child_process');
  const os = require('node:os');

  it('no gh and an unreachable site: exit 2 with NOT CHECKED lines, never READY TO SUBMIT', () => {
    const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f48-nogh-'));
    try {
      const r = spawnSync(process.execPath, [PREFLIGHT, '--base', 'http://127.0.0.1:1'], {
        encoding: 'utf8', timeout: 50000, env: { ...process.env, PATH: emptyBin, NO_COLOR: '1' },
      });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stdout, /NOT CHECKED/);
      assert.match(r.stdout, /app permissions not checked/);
      assert.match(r.stdout, /app config not checked/);
      assert.doesNotMatch(r.stdout, /READY TO SUBMIT/);
      assert.doesNotMatch(r.stdout, /SKIP/);
    } finally {
      fs.rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  it('--urls prints Setup/Callback/Webhook from the one domain resolver', () => {
    const { appUrls } = require('../scripts/marketplace-preflight.js');
    const u = appUrls('https://example.test/');
    assert.equal(u['Setup URL'], 'https://example.test/github/setup');
    assert.equal(u['Callback URL'], 'https://example.test/api/github/callback');
    assert.equal(u['Webhook URL'], 'https://example.test/api/webhook');
    const r = spawnSync(process.execPath, [PREFLIGHT, '--urls'], { encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^Setup URL: https?:\/\/\S+\/github\/setup$/m);
  });
});
