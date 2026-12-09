'use strict';
// Real PostgreSQL 16 proof for scripts/ops/export-rule-noise-snapshot.js -> scripts/generate-rule-demotions.js (GT-S.0).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const [fs, os, path] = ['node:fs', 'node:os', 'node:path'].map(require);

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');
const { startLocalPg } = require('../helpers/pg-local');
const [{ runMigrations }, { fromUrl }, { closePools }] = ['migrate/runner', 'migrate/adapter', 'db-driver']
  .map((f) => require(path.join(ROOT, 'website', 'app', 'lib', f)));
const { exportRuleNoiseSnapshot, toOpaqueOrgKey, EXIT } = require(path.join(ROOT, 'scripts', 'ops', 'export-rule-noise-snapshot'));
const { applyDemotion, evaluateTelemetryDemotion } = require(path.join(ROOT, 'src', 'core', 'rule-demotion'));

const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED: ${pg.reason}`;
if (skip) process.stdout.write(`# export-rule-noise-snapshot-pg: ${skip}\n`);
if (skip && process.env.GATETEST_REQUIRE_PG === '1') it('GATETEST_REQUIRE_PG=1 needs PostgreSQL 16+', () => assert.fail(skip));

describe('export-rule-noise-snapshot end-to-end on real PostgreSQL 16', { skip }, () => {
  const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-noise-export-pg-'));

  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url, PG_ENV), MIGRATIONS)).current, true);
    await pg.sql`ALTER TABLE scan_findings ADD COLUMN IF NOT EXISTS org_hash TEXT`;
  });

  after(async () => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await closePools();
    if (pg.available) pg.stop();
  });

  it('fails closed (not_checked exit 3) on an unmigrated database without writing --out', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE noise_empty_db;')).code, 0);
    const out = path.join(tmpDir, 'should-not-exist.json');
    const res = await exportRuleNoiseSnapshot({ days: 90, out, dryRun: false, env: { ...PG_ENV, DATABASE_URL: pg.urlFor('noise_empty_db') } });
    assert.deepEqual([res.status, res.exitCode, fs.existsSync(out)], ['not_checked', EXIT.NOT_CHECKED, false]);
    assert.match(res.reason, /scan_findings/);
  });

  it('exports real PG rows, hashes PII orgs, and feeds generate-rule-demotions with protected-family & org-floor guards', async () => {
    const orgs = ['alice@acme.example', 'bob@beta.example', `em:${'a'.repeat(64)}`, `org_${'b'.repeat(32)}`, 'carol@gamma.example', 'dave@delta.example'];
    const bothRules = JSON.stringify([{ id: 'seo:title-empty', fired: 7, silenced: 3 }, { id: 'security:env-secret', fired: 7, silenced: 3 }]);
    for (let i = 0; i < orgs.length; i += 1) {
      const mins = (orgs.length - i) * 10;
      await pg.sql`INSERT INTO scan_findings (ts, source, rules, org_hash) VALUES (NOW() - (${mins} * INTERVAL '1 minute'), 'cli', ${bothRules}::jsonb, ${orgs[i]})`;
    }
    // 4-org control rule: 8 scans (>= MIN_SCANS) & 64 findings (>= 50), 37.5% silenced, but only 4 distinct orgs (< 5).
    const ctrl = JSON.stringify([{ id: 'seo:h1-missing', fired: 5, silenced: 3 }]);
    for (let i = 0; i < 4; i += 1) {
      await pg.sql`INSERT INTO scan_findings (ts, source, rules, org_hash) VALUES (NOW() - INTERVAL '2 days', 'mcp', ${ctrl}::jsonb, ${orgs[i]})`;
      await pg.sql`INSERT INTO scan_findings (ts, source, rules, org_hash) VALUES (NOW() - INTERVAL '3 days', 'website', ${ctrl}::jsonb, ${orgs[i]})`;
    }
    const noise = JSON.stringify([{ id: 'seo:robots-txt', fired: 1, silenced: 9 }]);
    await pg.sql`INSERT INTO scan_findings (ts, source, rules, org_hash) VALUES (NOW() - INTERVAL '1 day', 'cli', ${noise}::jsonb, ${null})`;
    await pg.sql`INSERT INTO scan_findings (ts, source, rules, org_hash) VALUES (NOW() - INTERVAL '1 day', 'cli', '{}'::jsonb, ${orgs[0]})`;
    await pg.sql`INSERT INTO scan_findings (ts, source, rules, org_hash) VALUES (NOW() - INTERVAL '1 day', 'fixture', ${noise}::jsonb, 'eve@fixture.example')`;
    await pg.sql`INSERT INTO scan_findings (ts, source, rules, org_hash) VALUES (NOW() - INTERVAL '120 days', 'cli', ${noise}::jsonb, 'old@expired.example')`;

    // --limit 2 must retain the 2 NEWEST rows (DESC LIMIT) while outputting ascending (ts, id) order.
    const lim = await exportRuleNoiseSnapshot({ days: 90, limit: 2, dryRun: true, env: { ...PG_ENV, DATABASE_URL: pg.url } });
    assert.deepEqual([lim.status, lim.exportedRows], ['ok', 2]);
    assert.ok(lim.rows[0].ts < lim.rows[1].ts, 'output must be ascending by ts');
    assert.deepEqual(lim.rows.map((r) => r.org), [toOpaqueOrgKey(orgs[4]), toOpaqueOrgKey(orgs[5])]);

    const snapPath = path.join(tmpDir, 'rule-noise-snapshot.json');
    const exp = await exportRuleNoiseSnapshot({ days: 90, out: snapPath, dryRun: false, env: { ...PG_ENV, DATABASE_URL: pg.url } });
    assert.deepEqual([exp.status, exp.exitCode, exp.wroteFile, exp.exportedRows, exp.distinctOrgs, exp.unattributedRows], ['ok', EXIT.OK, true, 14, 6, 1]);

    const rawSnap = fs.readFileSync(snapPath, 'utf8');
    for (const pii of ['alice@acme.example', 'bob@beta.example', 'carol@gamma.example', 'dave@delta.example', 'acme.example', '@']) {
      assert.ok(!rawSnap.includes(pii), `PII leaked into snapshot: ${pii}`);
    }
    const snapRows = JSON.parse(rawSnap);
    assert.ok(snapRows.some((r) => r.org === `em:${'a'.repeat(64)}`) && snapRows.some((r) => r.org === `org_${'b'.repeat(32)}`));

    const genScript = path.join(ROOT, 'scripts', 'generate-rule-demotions.js');
    const dryGen = spawnSync(process.execPath, [genScript, '--snapshot', snapPath, '--dry-run'], { encoding: 'utf8' });
    assert.equal(dryGen.status, 0, dryGen.stderr);

    const demotionsPath = path.join(tmpDir, 'rule-demotions.json');
    const gen = spawnSync(process.execPath, [genScript, '--snapshot', snapPath, '--out', demotionsPath], { encoding: 'utf8' });
    assert.equal(gen.status, 0, gen.stderr);
    const out = JSON.parse(fs.readFileSync(demotionsPath, 'utf8'));
    assert.equal(out.status, 'ok');

    // 1. Demotable rule IS demoted error -> warning.
    const demoted = out.demotions['seo:title-empty'];
    assert.ok(demoted);
    assert.deepEqual([demoted.from, demoted.to, demoted.orgs, demoted.protectedFamily], ['error', 'warning', 6, undefined]);

    // 2. Protected secrets rule never drops below warning (protected family floor immunity).
    const secEntry = out.demotions['security:env-secret'];
    assert.ok(secEntry);
    assert.deepEqual([secEntry.protectedFamily, secEntry.to], ['secrets', 'warning']);
    const floorCheck = evaluateTelemetryDemotion({
      ruleId: 'security:env-secret', currentSeverity: 'warning', targetSeverity: 'info',
      silencedRate: secEntry.silencedRate, sampleSize: secEntry.sampleSize, distinctOrgs: secEntry.orgs,
    });
    assert.deepEqual([floorCheck.allowed, floorCheck.severity, floorCheck.reason], [false, 'warning', 'protected_family_floor']);
    const refused = applyDemotion('security:env-secret', 'error', { demotions: { 'security:env-secret': { ...secEntry, to: 'info' } } });
    assert.deepEqual([refused.severity, refused.reason], ['error', 'protected_family_floor']);

    // 3. 4-org rule lands in notEnoughData (anti-poisoning floor).
    assert.equal(out.demotions['seo:h1-missing'], undefined);
    const held = out.notEnoughData.find((r) => r.id === 'seo:h1-missing');
    assert.ok(held, JSON.stringify(out.notEnoughData));
    assert.match(held.reason, /4 distinct org/);
  });
});
