#!/usr/bin/env node
'use strict';
/**
 * Master-key rotation sweep for the admin secrets store
 * (docs/ops/secrets-panel.md "Rotating the master key"). Run ON THE BOX:
 *
 *   cd /opt/gatetest
 *   node scripts/ops/secrets-rekey.js           # dry run: which rows are not on the write key
 *   APPLY=1 node scripts/ops/secrets-rekey.js   # re-encrypt them, in batches
 *
 * Keys come from the environment ONLY — GATETEST_SECRETS_MASTER_KEY (the
 * current / old key) and GATETEST_SECRETS_MASTER_KEY_NEXT (the new key) —
 * filled from the app env file when not exported. Never from argv.
 *
 * Every row names the key that encrypted it (`key_version` = v1:<key id>).
 * The write key is NEXT when set, else the current key. A row on any other key
 * is decrypted with the key it names and re-encrypted with the write key; the
 * UPDATE only lands if the row still carries the version this sweep read, so a
 * concurrent edit is never overwritten — re-run and it is picked up. A moved
 * row's audit row is written in the SAME statement as its UPDATE, so a failure
 * leaves neither. Rows whose
 * key is not loaded are reported, not touched. Re-runnable: a finished sweep
 * reports 0 pending. Prints names and key ids only.
 */

const path = require('path');
const { LIB, WEB, bootEnv, openScriptStore, isApply } = require('./secrets-common');

const { loadKeyring, decrypt, encrypt } = require(path.join(LIB, 'secrets', 'crypto.js'));
const { appendAudit } = require(path.join(LIB, 'secrets', 'audit.js'));

const BATCH = 25;
const ACTOR = 'ops:rekey';

/** One audit row for a rekey outcome; the entry is appendAudit's shape. */
function rekeyEntry(item, to, outcome) {
  return { actor: ACTOR, action: 'rekey', name: item.name, ip: 'box', outcome, detail: `${item.from}->${to}` };
}

/** Pure plan: which rows need re-encryption to the keyring's write key. */
function planRekey(rows, keyring) {
  return rows
    .filter((r) => r.keyVersion !== keyring.writeVersion)
    .map((r) => ({ name: r.name, from: r.keyVersion, loaded: Boolean(keyring.keyFor(r.keyVersion)) }));
}

/**
 * Re-encrypt one planned row. A row that moved is audited IN THE SAME STATEMENT
 * as its update (adapter.replaceCipherAudited), so the new cipher never exists
 * without its audit row. Every other outcome changed nothing and is audited by
 * the caller (auditOutcome). A statement that throws wrote neither.
 * @returns {Promise<'rekeyed'|'key-not-loaded'|'changed-concurrently'|'decrypt-failed'|'write-failed'>}
 */
async function rekeyOne(adapter, keyring, item, opts = {}) {
  if (!item.loaded) return 'key-not-loaded';
  const row = await adapter.getSecret(item.name);
  if (!row || row.keyVersion !== item.from) return 'changed-concurrently';
  let plain;
  try { plain = decrypt(keyring, item.name, row); } catch { return 'decrypt-failed'; }
  const sealed = encrypt(keyring, item.name, plain);
  plain = null;
  let moved = false;
  const chain = {
    lastAudit: () => adapter.lastAudit(),
    insertAudit: async (r) => { moved = await adapter.replaceCipherAudited(item.name, item.from, sealed, r); },
  };
  try {
    await appendAudit(chain, rekeyEntry(item, keyring.writeVersion, 'rekeyed'), { now: opts.now });
  } catch {
    return 'write-failed';
  }
  return moved ? 'rekeyed' : 'changed-concurrently';
}

/** Audit an outcome that changed no row. @returns {Promise<boolean>} whether the row was written */
async function auditOutcome(adapter, keyring, item, outcome, opts = {}) {
  try {
    await appendAudit(adapter, rekeyEntry(item, keyring.writeVersion, outcome), { now: opts.now });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const apply = isApply();
  const { env } = bootEnv();
  const keyring = loadKeyring(env, { exampleFiles: [path.join(WEB, '.env.example')] });
  const { adapter } = openScriptStore();
  const plan = planRekey(await adapter.listSecrets(), keyring);
  console.log(`[secrets-rekey] target version ${keyring.writeVersion}${keyring.nextVersion ? ' (NEXT)' : ' (current)'}; ${plan.length} row(s) to move`);
  const counts = {};
  for (let i = 0; i < plan.length; i += BATCH) {
    for (const item of plan.slice(i, i + BATCH)) {
      const outcome = apply ? await rekeyOne(adapter, keyring, item) : (item.loaded ? 'pending' : 'key-not-loaded');
      counts[outcome] = (counts[outcome] || 0) + 1;
      if (apply && outcome !== 'rekeyed' && !(await auditOutcome(adapter, keyring, item, outcome))) {
        counts['audit-not-written'] = (counts['audit-not-written'] || 0) + 1;
      }
      console.log(`${item.name.padEnd(36)} ${item.from} -> ${keyring.writeVersion}  ${outcome}`);
    }
  }
  console.log(`[secrets-rekey] ${apply ? 'APPLIED' : 'dry run — set APPLY=1 to write'}: ${JSON.stringify(counts)}`);
  if (counts['key-not-loaded'] || counts['decrypt-failed'] || counts['write-failed'] || counts['audit-not-written']) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[secrets-rekey] failed: ${err && (err.reason || err.message)}`);
    process.exit(1);
  });
}

module.exports = { planRekey, rekeyOne, auditOutcome };
