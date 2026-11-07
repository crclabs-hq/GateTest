#!/usr/bin/env node
'use strict';
/**
 * import-tallrig-env.js — one-time, idempotent, audited move of the box's
 * legacy pulled secrets into GateTest's own vault (ADR-007).
 *
 * Until 2026-10-31 a box could hold runtime secrets in
 * /var/lib/gatetest/unit-env/tallrig.env (rendered by the retired Tallrig
 * pull). GateTest's vault (platform_secrets, edited at /admin/secrets) is now
 * the only source of truth, so before anything stops reading that file its
 * values must be in the vault. deploy-on-box.sh runs this once per box,
 * guarded by a marker file.
 *
 * It answers one of FOUR states and never fails silently:
 *   done              the marker exists; nothing to do (a stray tallrig.env is swept aside)
 *   nothing_to_import there is no tallrig.env on this box
 *   imported          every name is in the vault, platform.env holds every effective
 *                     value, the marker is written, tallrig.env is renamed away
 *   not_checked       the import could not be proved (store not ready, database
 *                     unreachable, a name refused, a write failed): NOTHING is
 *                     marked and tallrig.env STAYS where it is, so the web unit
 *                     keeps loading it and no secret is lost
 *
 * Exit codes: 0 done / nothing_to_import / imported, 2 not_checked.
 *
 * Effective value (so migration changes no running value): platform.env beat
 * tallrig.env in the unit's load order, so a name's value is platform.env's
 * when present, else tallrig.env's. A name already in the vault is never
 * overwritten (it is listed as "vault_differs" when the effective value
 * differs; the panel's pending-apply state shows it). Every vault write is
 * audited with actor `migration:tallrig-env`. Prints names and counts only:
 * never a value.
 */

const fs = require('node:fs');
const path = require('node:path');

const LIB = path.join(__dirname, '..', '..', 'website', 'app', 'lib');
const { parseEnvFile } = require(path.join(LIB, 'secrets', 'render-env.js'));
const { materialize, unitEnvPath } = require(path.join(LIB, 'secrets', 'materialize.js'));

const ACTOR = 'migration:tallrig-env';
const WHO = { actor: ACTOR, ip: 'box' };
const LEGACY_FILE = 'tallrig.env';
const MARKER_FILE = '.tallrig-env-imported';
const MIGRATED_SUFFIX = '.migrated';

/** Where the files live, from the same variable the vault's renderer uses. */
function pathsOf(env = process.env) {
  const platformEnv = unitEnvPath(env);
  const dir = path.dirname(platformEnv);
  return {
    dir, platformEnv,
    legacy: (env.GATETEST_LEGACY_TALLRIG_ENV || '').trim() || path.join(dir, LEGACY_FILE),
    marker: path.join(dir, MARKER_FILE),
  };
}

function readMap(file) {
  try {
    return { map: parseEnvFile(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    return err && err.code === 'ENOENT' ? { map: null } : { error: (err && err.code) || 'read_failed' };
  }
}

function notChecked(reason, extra = {}) {
  return { state: 'not_checked', reason, ...extra };
}

/** Rename tallrig.env aside (kept as a 0600 backup until the owner deletes it). */
function sweepLegacy(p) {
  try {
    fs.renameSync(p.legacy, `${p.legacy}${MIGRATED_SUFFIX}`);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function writeMarker(p, doc) {
  const tmp = `${p.marker}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, p.marker);
}

/** Put every legacy name the vault lacks into the vault; collect failures by name and code. */
async function importMissing(store, legacy, platform, stored) {
  const imported = [];
  const present = [];
  const differs = [];
  const failed = [];
  for (const [name, legacyValue] of legacy) {
    const effective = platform.has(name) ? platform.get(name) : legacyValue;
    if (stored.has(name)) {
      present.push(name);
      if (effective !== (await store.get(name).catch(() => null))) differs.push(name);
      continue;
    }
    try {
      await store.set(name, effective, WHO);
      imported.push(name);
    } catch (err) {
      failed.push({ name, code: (err && (err.code || err.reason || err.name)) || 'set_failed' });
    }
  }
  return { imported, present, differs, failed };
}

/** platform.env after the move: every line it holds today, plus the legacy-only names. */
function renderEntries(legacy, platform) {
  const out = new Map(platform);
  for (const [name, value] of legacy) if (!out.has(name)) out.set(name, value);
  return [...out].map(([name, value]) => ({ name, value }));
}

/**
 * @param {{ store:object, env?:object }} deps  store: createSecretsStore(...) (or a test double)
 */
async function migrate(deps) {
  const env = deps.env || process.env;
  const p = pathsOf(env);
  if (fs.existsSync(p.marker)) {
    if (fs.existsSync(p.legacy)) sweepLegacy(p);
    return { state: 'done' };
  }
  const leg = readMap(p.legacy);
  if (leg.error) return notChecked(`legacy_unreadable:${leg.error}`);
  if (!leg.map) return { state: 'nothing_to_import' };
  const plat = readMap(p.platformEnv);
  if (plat.error) return notChecked(`platform_env_unreadable:${plat.error}`);
  const platform = plat.map || new Map();

  const st = deps.store.status();
  if (!st.storeReady) return notChecked(`store_not_ready:${st.storeError || 'unknown'}`);
  let stored;
  let result;
  try {
    stored = new Set((await deps.store.list()).map((r) => r.name));
    result = await importMissing(deps.store, leg.map, platform, stored);
  } catch (err) {
    if (err && err.code === 'schema_not_checked') return notChecked('schema_not_checked');
    return notChecked(`store_failed:${(err && (err.reason || err.code || err.name)) || 'error'}`);
  }
  if (result.failed.length) return notChecked('names_refused', { failed: result.failed, imported: result.imported });

  const wrote = materialize({ entries: renderEntries(leg.map, platform), path: p.platformEnv, allowRemoving: [] });
  if (!wrote.applied) return notChecked(`platform_env_not_written:${wrote.reason}`, { imported: result.imported });

  try {
    await deps.store.audit({
      ...WHO, action: 'import', name: null, outcome: 'ok',
      detail: `imported=${result.imported.length} already_in_vault=${result.present.length} vault_differs=${result.differs.length}`,
    }, []);
    writeMarker(p, { at: new Date().toISOString(), imported: result.imported.length, already: result.present.length });
  } catch (err) {
    return notChecked(`marker_not_written:${(err && (err.code || err.name)) || 'error'}`, { imported: result.imported });
  }
  return { state: 'imported', ...result, legacyMovedAside: sweepLegacy(p) };
}

function report(r) {
  const list = (a) => (a && a.length ? ` ${a.join(',')}` : ' none');
  const lines = [`[tallrig-env-import] state=${r.state}${r.reason ? ` reason=${r.reason}` : ''}`];
  if (r.imported) lines.push(`[tallrig-env-import] imported into the vault (${r.imported.length}):${list(r.imported)}`);
  if (r.present && r.present.length) lines.push(`[tallrig-env-import] already in the vault (${r.present.length}); vault differs from the live value:${list(r.differs)}`);
  if (r.failed) lines.push(`[tallrig-env-import] refused (${r.failed.length}):${list(r.failed.map((f) => `${f.name}(${f.code})`))}`);
  if (r.state === 'not_checked') {
    lines.push('[tallrig-env-import] NOT CHECKED: the web unit keeps loading tallrig.env; no secret was removed. Fix the reason above, then the next deploy retries.');
  }
  if (r.state === 'imported' && !r.legacyMovedAside) lines.push('[tallrig-env-import] WARNING: tallrig.env could not be renamed; platform.env still wins over it.');
  return lines.join('\n');
}

async function main() {
  let store;
  try {
    ({ store } = require('../ops/secrets-common.js').openScriptStore());
  } catch (err) {
    const r = notChecked(`store_open_failed:${(err && (err.code || err.message)) || 'error'}`);
    // With no marker and no legacy file there is nothing to protect: not a failure.
    const p = pathsOf();
    if (fs.existsSync(p.marker) || !fs.existsSync(p.legacy)) {
      process.stdout.write(`[tallrig-env-import] state=${fs.existsSync(p.marker) ? 'done' : 'nothing_to_import'}\n`);
      return 0;
    }
    process.stdout.write(`${report(r)}\n`);
    return 2;
  }
  const r = await migrate({ store });
  process.stdout.write(`${report(r)}\n`);
  return r.state === 'not_checked' ? 2 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    process.stdout.write(`${report(notChecked(`unexpected:${(err && err.name) || 'error'}`))}\n`);
    process.exit(2);
  });
}

module.exports = { migrate, pathsOf, report, ACTOR, MARKER_FILE, LEGACY_FILE };
