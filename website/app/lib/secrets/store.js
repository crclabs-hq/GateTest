'use strict';
/**
 * The admin secrets store — encrypted rows + audit, over an adapter.
 *
 * Tables (created by store-pg.js ensureSchema, the CREATE TABLE IF NOT EXISTS
 * pattern every store in app/lib uses):
 *   platform_secrets(name PK, ciphertext, iv, tag, key_version, fingerprint,
 *                    updated_at, updated_by, last_verified_at, liveness)
 *   platform_secret_audit(id, at, actor, action, name, ip, outcome, detail,
 *                         prev_hash UNIQUE, hash)
 *
 * The adapter is injected so the whole store runs against an in-memory
 * adapter in tests; store-pg.js is the Postgres one. No function here logs.
 *
 * No audit, no effect: set, remove and reveal never take effect without their
 * audit row (writeAudited / auditRequired below); a failed audit is a 503
 * `audit_unavailable` with the store as it was.
 */

const { loadKeyring, encrypt, decrypt, fingerprint, StoreUnavailable } = require('./crypto');
const { checkName, checkValue } = require('./reserved');
const { appendAudit } = require('./audit');
const { inspectEnvValue } = require('../env-placeholder');

/** A request the caller got wrong — carries the HTTP status the route returns. */
class SecretsError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'SecretsError';
    this.code = code;
    this.status = status;
  }
}

const NAME_STATUS = { invalid_name: 400, reserved_name: 409 };

/** StoreUnavailable reasons for an audit that could not be written (the route answers 503). */
const AUDIT_UNAVAILABLE = 'audit_unavailable';
/** The audit failed AND the compensating write failed: the row may be changed, unaudited. */
const ROLLBACK_FAILED = 'audit_unavailable_rollback_failed';

function assertName(name) {
  const c = checkName(name);
  if (!c.ok) throw new SecretsError(c.error, NAME_STATUS[c.error]);
}

/**
 * Put a row back exactly as it was read: ciphertext, key version, fingerprint,
 * updated_at/by through upsertSecret, then the liveness columns upsertSecret
 * clears on a fingerprint change.
 */
async function restoreRow(adapter, before) {
  await adapter.upsertSecret(before);
  await adapter.setLiveness(before.name, before.liveness || null, before.lastVerifiedAt || null);
}

/**
 * @param {{ adapter:object, env?:Record<string,string|undefined>, now?:()=>number,
 *           exampleFiles?:string[] }} deps
 */
function createSecretsStore(deps) {
  const adapter = deps.adapter;
  const env = deps.env || process.env;
  const now = deps.now || Date.now;
  let keyring = null;

  function ring() {
    if (!keyring) keyring = loadKeyring(env, { exampleFiles: deps.exampleFiles });
    return keyring;
  }

  function status() {
    try {
      const k = ring();
      return { storeReady: true, keyVersion: k.writeVersion };
    } catch (err) {
      return { storeReady: false, storeError: err && err.reason ? err.reason : 'store_unavailable', keyVersion: null };
    }
  }

  async function audit(entry, forbid) {
    return appendAudit(adapter, entry, { now, forbid });
  }

  async function list() {
    return adapter.listSecrets();
  }

  async function get(name) {
    const row = await adapter.getSecret(name);
    return row ? decrypt(ring(), name, row) : null;
  }

  /** Every stored secret, decrypted. Throws if ANY row fails — a render is all or nothing. */
  async function readAll() {
    const k = ring();
    const rows = await adapter.listSecrets();
    return rows.map((r) => ({ name: r.name, value: decrypt(k, r.name, r) }));
  }

  async function sameValueWarnings(name, value, fp) {
    const warnings = [];
    for (const r of await adapter.listSecrets()) {
      if (r.name === name || r.fingerprint !== fp) continue;
      try {
        if (decrypt(ring(), r.name, r) === value) warnings.push(`same_value_as:${r.name}`);
      } catch {
        // An unreadable row cannot be compared — say so rather than stay silent.
        warnings.push(`unreadable:${r.name}`);
      }
    }
    return warnings;
  }

  /** Append an audit row the action cannot go without; a failed append refuses the action. */
  async function auditRequired(entry, forbid) {
    try {
      return await audit(entry, forbid);
    } catch {
      throw new StoreUnavailable(AUDIT_UNAVAILABLE, `${entry.action} refused: the audit row could not be written`);
    }
  }

  /**
   * A change and its audit row land together or not at all — the rule reveal
   * already follows. 2026-10-16: set() upserted, THEN appended the audit; with
   * insertAudit failing (57P01) the route answered 503 while RESEND_API_KEY
   * sat stored, unaudited and never applied.
   *
   * When the adapter has `atomic(row)` it writes the change and the audit row
   * in ONE statement (store-pg.js), and appendAudit's prev_hash retry re-runs
   * that whole statement. Otherwise: write, audit, and on a failed audit
   * `undo()` puts the row back as it was read. `write`/`atomic` answer whether
   * anything changed; nothing changed means nothing to audit here.
   */
  async function writeAudited({ atomic, write, undo, entry, forbid }) {
    if (atomic) return writeAtomically(atomic, entry, forbid);
    if (!(await write())) return false;
    try {
      await audit(entry, forbid);
    } catch {
      try {
        await undo();
      } catch {
        throw new StoreUnavailable(ROLLBACK_FAILED, `${entry.action} could not be audited NOR rolled back: ${entry.name} may be changed without an audit row`);
      }
      throw new StoreUnavailable(AUDIT_UNAVAILABLE, `${entry.action} rolled back: the audit row could not be written`);
    }
    return true;
  }

  async function writeAtomically(atomic, entry, forbid) {
    let changed = false;
    const chain = {
      lastAudit: () => adapter.lastAudit(),
      insertAudit: async (row) => { changed = await atomic(row); },
    };
    try {
      await appendAudit(chain, entry, { now, forbid });
    } catch {
      throw new StoreUnavailable(AUDIT_UNAVAILABLE, `${entry.action} refused: the change and its audit row are one statement and it failed — nothing was written`);
    }
    return changed;
  }

  async function set(name, value, ctx) {
    assertName(name);
    const v = checkValue(value);
    if (!v.ok) throw new SecretsError(v.error, 400);
    const k = ring();
    const fp = fingerprint(value);
    const warnings = await sameValueWarnings(name, value, fp);
    if (!inspectEnvValue(name, value).ok) warnings.push('looks_like_placeholder');
    const before = await adapter.getSecret(name);
    const record = {
      name, ...encrypt(k, name, value), fingerprint: fp, updatedAt: new Date(now()).toISOString(), updatedBy: ctx.actor,
    };
    await writeAudited({
      atomic: adapter.upsertSecretAudited && ((row) => adapter.upsertSecretAudited(record, row)),
      write: async () => { await adapter.upsertSecret(record); return true; },
      undo: () => (before ? restoreRow(adapter, before) : adapter.deleteSecret(name)),
      entry: {
        actor: ctx.actor, action: 'set', name, ip: ctx.ip, outcome: 'ok',
        detail: before ? `fingerprint ${before.fingerprint}->${fp}` : `created fingerprint ${fp}`,
      },
      forbid: [value],
    });
    return { fingerprint: fp, warnings };
  }

  async function remove(name, ctx) {
    assertName(name);
    ring();
    const who = { actor: ctx.actor, action: 'delete', name, ip: ctx.ip };
    const before = await adapter.getSecret(name);
    const removed = before ? await writeAudited({
      atomic: adapter.deleteSecretAudited && ((row) => adapter.deleteSecretAudited(name, row)),
      write: () => adapter.deleteSecret(name),
      undo: () => restoreRow(adapter, before),
      entry: { ...who, outcome: 'ok', detail: `fingerprint ${before.fingerprint}` },
    }) : false;
    // Nothing was there (or a concurrent delete got it first): the attempt is still audited.
    if (!removed) await auditRequired({ ...who, outcome: 'not_found' });
    return { removed };
  }

  /** Audited BEFORE the value is returned; no audit row, no value. */
  async function reveal(name, ctx) {
    assertName(name);
    const row = await adapter.getSecret(name);
    if (!row) {
      await auditRequired({ actor: ctx.actor, action: 'reveal', name, ip: ctx.ip, outcome: 'not_found' });
      throw new SecretsError('not_found', 404);
    }
    const value = decrypt(ring(), name, row);
    await auditRequired({ actor: ctx.actor, action: 'reveal', name, ip: ctx.ip, outcome: 'ok', detail: `fingerprint ${row.fingerprint}` }, [value]);
    return value;
  }

  async function markVerified(name, liveness, atIso) {
    return adapter.setLiveness(name, liveness, atIso);
  }

  return {
    status, audit, list, get, readAll, set, remove, reveal, markVerified,
    listAudit: (n) => adapter.listAudit(n),
    allAudit: () => adapter.allAudit(),
    stepUpAttempts: (key, sinceIso) => adapter.countStepUp(key, sinceIso),
    recordStepUpAttempt: (key, atIso) => adapter.recordStepUp(key, atIso),
  };
}

module.exports = { createSecretsStore, SecretsError, AUDIT_UNAVAILABLE, ROLLBACK_FAILED };
