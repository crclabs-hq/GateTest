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
 *   platform_secret_history(id, name, ciphertext, iv, tag, key_version,
 *                           fingerprint, replaced_at, replaced_by) — the last
 *                           HISTORY_KEEP versions a set/delete replaced,
 *                           sealed exactly like the live row; restore re-seals.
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
const { GuardRefusal, claimReveal } = require('./reveal-guard');
const { confirmStepUp } = require('./step-up-flow');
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

/** Versions kept per secret. */
const HISTORY_KEEP = 10;
const HISTORY_UNAVAILABLE = 'history_unavailable';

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
 *           exampleFiles?:string[], alert?:(text:string)=>Promise<void> }} deps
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

  /**
   * Keep the row about to be replaced or deleted. Fail closed: if the old value
   * cannot be kept, it is not destroyed (a 503 and the row as it was).
   */
  async function keepHistory(before, ctx, nextFingerprint) {
    if (!before || before.fingerprint === nextFingerprint) return;
    try {
      await adapter.pushHistory(before, ctx.actor, new Date(now()).toISOString());
    } catch {
      throw new StoreUnavailable(HISTORY_UNAVAILABLE, 'the previous version could not be kept, so nothing was changed');
    }
    try { await adapter.pruneHistory(before.name, HISTORY_KEEP); } catch { /* error-ok: pruning is housekeeping */ }
  }

  async function set(name, value, ctx, how = {}) {
    assertName(name);
    const v = checkValue(value);
    if (!v.ok) throw new SecretsError(v.error, 400);
    const k = ring();
    const fp = fingerprint(value);
    const warnings = await sameValueWarnings(name, value, fp);
    if (!inspectEnvValue(name, value).ok) warnings.push('looks_like_placeholder');
    const before = await adapter.getSecret(name);
    await keepHistory(before, ctx, fp);
    const record = {
      name, ...encrypt(k, name, value), fingerprint: fp, updatedAt: new Date(now()).toISOString(), updatedBy: ctx.actor,
    };
    await writeAudited({
      atomic: adapter.upsertSecretAudited && ((row) => adapter.upsertSecretAudited(record, row)),
      write: async () => { await adapter.upsertSecret(record); return true; },
      undo: () => (before ? restoreRow(adapter, before) : adapter.deleteSecret(name)),
      entry: {
        actor: ctx.actor, action: how.action || 'set', name, ip: ctx.ip, outcome: 'ok',
        detail: `${how.detail ? `${how.detail}; ` : ''}${before ? `fingerprint ${before.fingerprint}->${fp}` : `created fingerprint ${fp}`}`,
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
    await keepHistory(before, ctx, null);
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
    // The reveal is counted against the actor's 10-per-10-minutes budget (and refused
    // during a 24 h lockout) BEFORE anything is decrypted; a grant that cannot be
    // written is a refusal. A name that does not exist never reaches here.
    try {
      await claimReveal(adapter, ctx.actor, now(), deps.alert);
    } catch (err) {
      if (!(err instanceof GuardRefusal)) throw err;
      await auditRequired({ actor: ctx.actor, action: 'reveal', name, ip: ctx.ip, outcome: err.code });
      throw err;
    }
    const value = decrypt(ring(), name, row);
    await auditRequired({ actor: ctx.actor, action: 'reveal', name, ip: ctx.ip, outcome: 'ok', detail: `fingerprint ${row.fingerprint}` }, [value]);
    return value;
  }

  /** Metadata of the kept versions, newest first. Never a value. */
  async function history(name) {
    assertName(name);
    const k = ring();
    const current = await adapter.getSecret(name);
    const rows = await adapter.listHistory(name, HISTORY_KEEP);
    return rows
      .filter((h) => !current || h.fingerprint !== current.fingerprint)
      .map((h) => ({ id: h.id, fingerprint: h.fingerprint, replacedAt: h.replacedAt, replacedBy: h.replacedBy, restorable: Boolean(k.keyFor(h.keyVersion)) }));
  }

  /**
   * Put a kept version back as the live value. It is decrypted under its own
   * key and name, then written like any set (re-sealed under the write key,
   * the replaced value itself kept in history), audited as `restore`.
   */
  async function restore(name, historyId, ctx) {
    assertName(name);
    const id = Number(historyId);
    if (!Number.isInteger(id) || id < 1) throw new SecretsError('invalid_history_id', 400);
    const h = await adapter.getHistory(name, id);
    if (!h) throw new SecretsError('not_found', 404);
    const value = decrypt(ring(), name, h);
    const out = await set(name, value, ctx, { action: 'restore', detail: `history #${id} (${h.fingerprint})` });
    return { fingerprint: out.fingerprint, warnings: out.warnings };
  }

  async function markVerified(name, liveness, atIso) {
    return adapter.setLiveness(name, liveness, atIso);
  }

  return {
    status, audit, list, get, readAll, set, remove, reveal, markVerified, history, restore,
    listAudit: (n, name) => (name ? adapter.listAuditFor(name, n) : adapter.listAudit(n)),
    allAudit: () => adapter.allAudit(),
    confirmStepUp: (args) => confirmStepUp({ adapter, alert: deps.alert, now: now(), ...args }),
    sessionCreatedAt: (jti) => adapter.sessionCreatedAt(jti),
  };
}

module.exports = { createSecretsStore, SecretsError, AUDIT_UNAVAILABLE, ROLLBACK_FAILED, HISTORY_KEEP, HISTORY_UNAVAILABLE };
