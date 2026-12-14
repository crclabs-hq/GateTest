'use strict';
/**
 * Paid audit packs (ADR-035 stage 4, GT-S.28): the catalog-derived PAID_PACKS
 * registry, the CLI gate, and the licence-key / pack-licence path. Gate unit
 * tests also exercise the `paidPacks` test seam with a real pack id.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { PACK_IDS, PAID_PACKS, isPaidPack, packEntitlement, entitlementForPackId, packNotCheckedLine } = require('../src/core/paid-packs');
const licensed = require('../src/core/licensed-modules');
const { runPackAudit, resolvePackOptions } = require('../bin/gatetest-audit');
const { siteUrl } = require('../src/core/site-url');

const ROOT = path.join(__dirname, '..');
const PACK = 'compliance-posture';
const OTHER = 'tech-dd-license';
const PAID = Object.freeze({ [PACK]: entitlementForPackId(PACK) });
const KEY = 'gtmcp_abcdefghijklmnopqrstuvwxyz0123456789';

function target() {
  const dir = makeTempDir('gt-paid-pack-');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  return dir;
}
const audit = (extra) => runPackAudit({ targetDir: target(), profile: PACK, packsDir: path.join(ROOT, 'packs'), formats: ['json'], ...extra });
const stubVerify = (entitlements) => async () => ({ status: 200, json: async () => ({ entitlements, org: 'acme', expiresAt: null }) });

describe('the registry', () => {
  it('is derived from the catalog pack list (GT-S.28) and frozen', () => {
    assert.deepStrictEqual(Object.keys(PAID_PACKS), [...PACK_IDS]);
    assert.ok(Object.keys(PAID_PACKS).length > 0);
    assert.ok(Object.isFrozen(PAID_PACKS));
  });

  it('every entry maps a real pack directory to pack:<id>', () => {
    for (const [id, ent] of Object.entries(PAID_PACKS)) {
      assert.strictEqual(ent, `pack:${id}`);
      assert.ok(fs.statSync(path.join(ROOT, 'packs', id)).isDirectory(), `${id} must be a pack`);
    }
  });

  it('isPaidPack ignores prototype names and non-strings', () => {
    for (const id of ['toString', '__proto__', 'constructor', 42, null]) assert.strictEqual(isPaidPack(id, PAID), false);
    assert.strictEqual(isPaidPack(PACK, PAID), true);
    assert.strictEqual(packEntitlement(OTHER, PAID), null);
  });

  it('the NOT CHECKED line names the entitlement and the site URL, never a literal host', () => {
    const line = packNotCheckedLine(PACK);
    assert.ok(line.includes(`pack:${PACK}`) && line.includes(siteUrl('/pricing')));
    assert.ok(!line.includes('\n'));
  });

  it('licensed-modules is the one resolver: the first-party grant covers module entitlements too', () => {
    assert.ok(licensed.allEntitlements().has('no-slop'));
  });
});

describe('the gate', () => {
  it('control: a paid pack with no key is NOT CHECKED, exit 2, never PASSED, never a crash', () => {
    const res = audit({ paidPacks: PAID });
    assert.strictEqual(res.verdict, 'NOT CHECKED');
    assert.strictEqual(res.exitCode, 2);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.needsKey, true);
    assert.strictEqual(res.report, null);
    assert.match(res.error, new RegExp(`pack:${PACK}`));
  });

  it('a paid pack with an entitlement set holding pack:<id> runs', () => {
    const res = audit({ paidPacks: PAID, entitlements: new Set([`pack:${PACK}`]) });
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.packId, PACK);
    assert.ok(res.report);
  });

  it('control: a key for a different pack is NOT CHECKED', () => {
    const res = audit({ paidPacks: PAID, entitlements: new Set([`pack:${OTHER}`, 'no-slop']) });
    assert.strictEqual(res.verdict, 'NOT CHECKED');
    assert.strictEqual(res.exitCode, 2);
  });

  it('control: a free pack is unaffected, with or without entitlements', () => {
    for (const extra of [{ paidPacks: {} }, { paidPacks: {}, entitlements: new Set() }]) {
      const res = audit(extra);
      assert.strictEqual(res.error, null);
      assert.ok(res.report);
    }
    assert.strictEqual(audit({ paidPacks: PAID, profile: OTHER, entitlements: new Set() }).error, null);
  });

  it('the first-party grant runs a paid pack (our own scripts), a plain process does not', () => {
    const probe = (grant) => spawnSync(process.execPath, ['-e', `
      const l = require('./src/core/licensed-modules');
      ${grant ? 'l.grantFirstParty();' : ''}
      const { runPackAudit } = require('./bin/gatetest-audit');
      const r = runPackAudit({ targetDir: process.argv[1], profile: '${PACK}', paidPacks: ${JSON.stringify(PAID)}, formats: ['json'] });
      console.log(r.error === null ? 'RAN' : r.verdict);
    `, target()], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...tempDirEnv(makeTempDir('gt-paid-env-')) } });
    assert.strictEqual(probe(true).stdout.trim(), 'RAN');
    assert.strictEqual(probe(false).stdout.trim(), 'NOT CHECKED');
  });
});

describe('the licence key path (same resolver as No-Slop, verify call stubbed)', () => {
  it('a key holding pack:<id> yields that entitlement; the gate then runs the pack', async () => {
    const res = await licensed.resolveEntitlements({ env: { GATETEST_API_KEY: KEY }, fetch: stubVerify([`pack:${PACK}`]) });
    assert.strictEqual(res.source, 'key');
    assert.ok(res.entitlements.has(`pack:${PACK}`));
    assert.strictEqual(audit({ paidPacks: PAID, entitlements: res.entitlements }).error, null);
  });

  it('control: a key for another pack resolves, but the gate says NOT CHECKED', async () => {
    const res = await licensed.resolveEntitlements({ env: { GATETEST_API_KEY: KEY }, fetch: stubVerify([`pack:${OTHER}`]) });
    assert.strictEqual(audit({ paidPacks: PAID, entitlements: res.entitlements }).verdict, 'NOT CHECKED');
  });

  it('control: a rejected key carries its reason into the plain line, and still runs nothing', async () => {
    const res = await licensed.resolveEntitlements({ env: { GATETEST_API_KEY: KEY }, fetch: async () => ({ status: 401, json: async () => ({}) }) });
    assert.strictEqual(res.keyReason, 'key rejected');
    const out = audit({ paidPacks: PAID, entitlements: res.entitlements, keyReason: res.keyReason });
    assert.strictEqual(out.exitCode, 2);
    assert.match(out.error, /key rejected/);
  });

  it('resolvePackOptions makes no verify call for a free pack and leaves argv untouched', async () => {
    let called = false;
    const argv = ['somewhere', '--profile=not-a-paid-pack'];
    const out = await resolvePackOptions(argv, { GATETEST_API_KEY: KEY }, async () => { called = true; return {}; });
    assert.strictEqual(called, false);
    assert.strictEqual(out, argv);
  });
});

describe('our own tooling', () => {
  it('the first-party audit wrapper takes the grant, then runs the same CLI entry', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'first-party-audit-cli.js'), 'utf8');
    assert.match(src, /require\('\.\.\/\.\.\/src\/core\/licensed-modules'\)\.grantFirstParty\(\)/);
    assert.match(src, /require\('\.\.\/\.\.\/bin\/gatetest-audit\.js'\)\.main\(/);
  });

  it('the wrapper runs a paid pack end to end under the first-party grant', () => {
    const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'lib', 'first-party-audit-cli.js'), target(), `--profile=${PACK}`], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...tempDirEnv(makeTempDir('gt-paid-fp-')) } });
    assert.strictEqual(JSON.parse(res.stdout).packId, PACK);
  });
});

describe('the CLI process', () => {
  it('control: a shipped pack with no key exits 2 NOT CHECKED and names the licence key', () => {
    const env = { ...process.env, ...tempDirEnv(makeTempDir('gt-paid-cli-')) };
    delete env.GATETEST_API_KEY;
    delete env.GATETEST_OFFLINE_ENTITLEMENT_TOKEN;
    delete env.GATETEST_PACK_LICENCE;
    const res = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest-audit.js'), target(), `--profile=${PACK}`, '--format=json'], { cwd: ROOT, encoding: 'utf8', env });
    assert.strictEqual(res.status, 2);
    assert.match(res.stderr, /NOT CHECKED.*licence key/);
  });
});
