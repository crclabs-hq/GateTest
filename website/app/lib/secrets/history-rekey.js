'use strict';
/**
 * Master-key sweep for the KEPT VERSIONS (platform_secret_history), the twin of
 * scripts/ops/secrets-rekey.js for live rows. A history row is sealed exactly
 * like a live row (name-bound v2 envelope), so after a key rotation or the
 * v1 -> v2 upgrade it is moved onto the write key the same way: decrypt under
 * the key it names, re-seal under the write key, and the UPDATE only lands if
 * the row still carries the key version the sweep read.
 *
 * Pure over an adapter (allHistory / replaceHistoryCipher) so it runs against
 * the in-memory adapter in tests. Never returns or logs a value.
 */

const { decrypt, encrypt } = require('./crypto');

/** Which kept versions are not on the write key. */
function planHistoryRekey(rows, keyring) {
  return rows
    .filter((r) => r.keyVersion !== keyring.writeVersion)
    .map((r) => ({ id: r.id, name: r.name, from: r.keyVersion, loaded: Boolean(keyring.keyFor(r.keyVersion)) }));
}

/**
 * @returns {Promise<'rekeyed'|'key-not-loaded'|'changed-concurrently'|'decrypt-failed'|'pending'>}
 */
async function rekeyHistoryRow(adapter, keyring, item, apply) {
  if (!item.loaded) return 'key-not-loaded';
  if (!apply) return 'pending';
  const row = await adapter.getHistory(item.name, item.id);
  if (!row || row.keyVersion !== item.from) return 'changed-concurrently';
  let plain;
  try { plain = decrypt(keyring, item.name, row); } catch { return 'decrypt-failed'; }
  const sealed = encrypt(keyring, item.name, plain);
  plain = null;
  return (await adapter.replaceHistoryCipher(item.id, item.from, sealed)) ? 'rekeyed' : 'changed-concurrently';
}

module.exports = { planHistoryRekey, rekeyHistoryRow };
