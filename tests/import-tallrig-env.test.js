'use strict';
/**
 * ADR-007: the one-time move of tallrig.env into GateTest's own vault.
 *
 * The property that matters (Doctrine 1, three states): an unmigrated or
 * failed-import box KEEPS its secrets. Every refusal below leaves tallrig.env
 * where it is, writes no marker and leaves platform.env byte-identical; the
 * success case is the control that the same fixture does import. Values are
 * random per run and are asserted absent from everything the script prints.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { createMemoryAdapter } = require('./helpers/secrets-memory-adapter');

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib', 'secrets');
const { createSecretsStore } = require(path.join(LIB, 'store.js'));
const { parseEnvFile } = require(path.join(LIB, 'render-env.js'));
const { verifyAuditChain } = require(path.join(LIB, 'audit.js'));
const imp = require(path.join(ROOT, 'scripts', 'deploy', 'import-tallrig-env.js'));

const KEY = crypto.randomBytes(32).toString('base64');
const val = () => `v_${crypto.randomBytes(12).toString('hex')}`;

function box({ legacy, platform, withKey = true, adapterOpts = { atomic: true } } = {}) {
  const dir = makeTempDir('gt-import-');
  const env = { GATETEST_UNIT_ENV_PATH: path.join(dir, 'platform.env') };
  if (legacy) fs.writeFileSync(path.join(dir, 'tallrig.env'), Object.entries(legacy).map(([k, v]) => `${k}="${v}"`).join('\n') + '\n');
  if (platform) fs.writeFileSync(env.GATETEST_UNIT_ENV_PATH, Object.entries(platform).map(([k, v]) => `${k}="${v}"`).join('\n') + '\n');
  const adapter = createMemoryAdapter(adapterOpts);
  const store = createSecretsStore({
    adapter, exampleFiles: [], env: withKey ? { GATETEST_SECRETS_MASTER_KEY: KEY } : {},
  });
  return { dir, env, adapter, store, file: (n) => path.join(dir, n) };
}

/** What systemd would load for the unit: tallrig.env, then platform.env (later wins). */
function effective(b) {
  const out = new Map();
  for (const f of ['tallrig.env', 'platform.env']) {
    try {
      for (const [k, v] of parseEnvFile(fs.readFileSync(b.file(f), 'utf8'))) out.set(k, v);
    } catch { /* absent */ }
  }
  return out;
}

describe('import-tallrig-env: a box that imports', () => {
  it('moves legacy-only names into the vault, keeps every live value, audits, marks, moves the file aside', async () => {
    const [a, b, c] = [val(), val(), val()];
    const platformB = val();
    const bx = box({ legacy: { RESEND_API_KEY: a, STRIPE_SECRET_KEY: b, SENTRY_DSN: c }, platform: { STRIPE_SECRET_KEY: platformB } });
    const before = effective(bx);
    const r = await imp.migrate({ store: bx.store, env: bx.env });
    assert.equal(r.state, 'imported');
    assert.deepEqual([...r.imported].sort(), ['RESEND_API_KEY', 'SENTRY_DSN', 'STRIPE_SECRET_KEY']);
    // The vault holds the effective value (platform.env beat tallrig.env before).
    assert.equal(await bx.store.get('STRIPE_SECRET_KEY'), platformB);
    assert.equal(await bx.store.get('RESEND_API_KEY'), a);
    // Zero change to what the unit would load, with tallrig.env GONE.
    assert.equal(fs.existsSync(bx.file('tallrig.env')), false);
    assert.equal(fs.existsSync(bx.file('tallrig.env.migrated')), true);
    assert.deepEqual([...effective(bx)].sort(), [...before].sort());
    assert.ok(fs.existsSync(bx.file(imp.MARKER_FILE)));
    // Audited under the migration actor, chain intact.
    const rows = bx.adapter.audit;
    assert.ok(rows.filter((x) => x.actor === imp.ACTOR && x.action === 'set').length === 3);
    assert.ok(rows.some((x) => x.actor === imp.ACTOR && x.action === 'import'));
    assert.equal(verifyAuditChain(rows).ok, true);
    // Never a value in the report or the audit trail.
    const text = imp.report(r) + JSON.stringify(rows);
    for (const v of [a, b, c, platformB]) assert.ok(!text.includes(v), 'a value leaked');
  });

  it('is idempotent: a second run is "done" and writes nothing; a stray tallrig.env is swept, not read', async () => {
    const bx = box({ legacy: { SENTRY_DSN: val() } });
    assert.equal((await imp.migrate({ store: bx.store, env: bx.env })).state, 'imported');
    const auditAfterFirst = bx.adapter.audit.length;
    fs.writeFileSync(bx.file('tallrig.env'), 'LATE_NAME="x1"\n');
    assert.equal((await imp.migrate({ store: bx.store, env: bx.env })).state, 'done');
    assert.equal(bx.adapter.audit.length, auditAfterFirst);
    assert.equal(fs.existsSync(bx.file('tallrig.env')), false);
  });

  it('a name already in the vault is never overwritten', async () => {
    const bx = box({ legacy: { SENTRY_DSN: val() } });
    const mine = val();
    await bx.store.set('SENTRY_DSN', mine, { actor: 'admin', ip: 'x' });
    const r = await imp.migrate({ store: bx.store, env: bx.env });
    assert.equal(r.state, 'imported');
    assert.deepEqual(r.imported, []);
    assert.deepEqual(r.differs, ['SENTRY_DSN']);
    assert.equal(await bx.store.get('SENTRY_DSN'), mine);
  });

  it('control: no tallrig.env at all is nothing_to_import and writes no marker', async () => {
    const bx = box({ platform: { SENTRY_DSN: val() } });
    assert.equal((await imp.migrate({ store: bx.store, env: bx.env })).state, 'nothing_to_import');
    assert.equal(fs.existsSync(bx.file(imp.MARKER_FILE)), false);
  });
});

describe('import-tallrig-env: an unmigrated box keeps its secrets (three-state, never silent)', () => {
  function assertUntouched(bx, before, platformBytes, r, reason) {
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, reason);
    assert.ok(fs.existsSync(bx.file('tallrig.env')), 'tallrig.env must stay in place');
    assert.equal(fs.existsSync(bx.file(imp.MARKER_FILE)), false, 'no marker on a failed import');
    assert.deepEqual([...effective(bx)].sort(), [...before].sort(), 'the live environment is unchanged');
    if (platformBytes === null) assert.equal(fs.existsSync(bx.file('platform.env')), false);
    else assert.equal(fs.readFileSync(bx.file('platform.env'), 'utf8'), platformBytes);
    assert.match(imp.report(r), /NOT CHECKED: the web unit keeps loading tallrig\.env/);
  }

  it('store not ready (no master key): not_checked, file kept', async () => {
    const bx = box({ legacy: { SENTRY_DSN: val(), RESEND_API_KEY: val() }, withKey: false });
    const before = effective(bx);
    assertUntouched(bx, before, null, await imp.migrate({ store: bx.store, env: bx.env }), /store_not_ready/);
  });

  it('a refused name (reserved) is not_checked and nothing is marked, even though other names imported', async () => {
    const bx = box({ legacy: { SENTRY_DSN: val(), DATABASE_URL: val() }, platform: { OTHER_NAME: val() } });
    const before = effective(bx);
    const bytes = fs.readFileSync(bx.file('platform.env'), 'utf8');
    const r = await imp.migrate({ store: bx.store, env: bx.env });
    assert.deepEqual(r.failed.map((f) => f.name), ['DATABASE_URL']);
    assertUntouched(bx, before, bytes, r, /names_refused/);
    // Control: the same fixture without the refused name does import.
    const ok = box({ legacy: { SENTRY_DSN: val() }, platform: { OTHER_NAME: val() } });
    assert.equal((await imp.migrate({ store: ok.store, env: ok.env })).state, 'imported');
  });

  it('a database that fails mid-import is not_checked, file kept', async () => {
    const bx = box({ legacy: { SENTRY_DSN: val() } });
    bx.adapter.listSecrets = async () => { throw new Error('connection refused'); };
    const before = effective(bx);
    assertUntouched(bx, before, null, await imp.migrate({ store: bx.store, env: bx.env }), /store_failed/);
  });

  it('an audit that cannot be written refuses the set: not_checked, file kept', async () => {
    const bx = box({ legacy: { SENTRY_DSN: val() } });
    bx.adapter.insertAudit = async () => { throw new Error('audit down'); };
    bx.adapter.upsertSecretAudited = async () => { throw new Error('audit down'); };
    const before = effective(bx);
    const r = await imp.migrate({ store: bx.store, env: bx.env });
    assertUntouched(bx, before, null, r, /names_refused/);
  });
});

describe('import-tallrig-env: the unit and the deploy are wired so the file is only dropped after the import', () => {
  const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

  it('the web unit still reads tallrig.env (legacy, absent once migrated) and no longer depends on the pull', () => {
    const unit = read('scripts', 'deploy', 'systemd', 'gatetest-web@.service');
    const lines = unit.split('\n').filter((l) => !l.startsWith('#'));
    assert.ok(lines.some((l) => l === 'EnvironmentFile=-/var/lib/gatetest/unit-env/tallrig.env'), 'an unmigrated box must keep loading it');
    assert.ok(lines.some((l) => l === 'EnvironmentFile=-/var/lib/gatetest/unit-env/platform.env'));
    assert.ok(lines.findIndex((l) => l.endsWith('tallrig.env')) < lines.findIndex((l) => l.endsWith('platform.env')), 'platform.env stays last');
    assert.ok(!lines.some((l) => /env-pull/.test(l)), 'the unit must not Want/After the retired pull');
  });

  it('deploy-on-box.sh runs the importer after npm install and before the build, tolerating exit 2, and retires the pull only on success', () => {
    const sh = read('scripts', 'deploy', 'deploy-on-box.sh');
    const iImport = sh.indexOf('import-tallrig-env.js');
    assert.ok(iImport > sh.indexOf('step npm-install-website') && iImport < sh.indexOf('step build\n'), 'order');
    assert.match(sh, /import-tallrig-env\.js[^\n]*\|\| IMPORT_RC=\$\?/);
    assert.match(sh, /IMPORT_RC" -eq 0 \][^\n]*\n[\s\S]{0,400}disable --now gatetest-env-pull/);
    assert.match(sh, /IMPORT_RC" -ne 0 \]/, 'a not_checked import is said out loud');
  });

  it('the retired pull is gone from the repo', () => {
    for (const f of [
      ['scripts', 'deploy', 'tallrig-env-pull.js'], ['scripts', 'deploy', 'tallrig-env-pull-dryrun.js'], ['scripts', 'deploy', 'install-env-pull.sh'],
      ['scripts', 'deploy', 'systemd', 'gatetest-env-pull.service'], ['scripts', 'deploy', 'systemd', 'gatetest-env-pull.timer'],
      ['scripts', 'deploy', 'systemd', 'gatetest-env-pull.path'], ['website', 'app', 'lib', 'secrets', 'tallrig-source.js'],
      ['website', 'app', 'lib', 'secrets', 'tallrig-pull-contract.js'], ['website', 'app', 'api', 'admin', 'secrets', 'pull', 'route.ts'],
    ]) assert.equal(fs.existsSync(path.join(ROOT, ...f)), false, f.join('/'));
  });
});
