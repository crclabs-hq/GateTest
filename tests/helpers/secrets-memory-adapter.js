'use strict';
/**
 * In-memory stand-in for website/app/lib/secrets/store-pg.js, with the one
 * constraint the audit chain relies on (prev_hash UNIQUE → code 23505).
 * `rows` and `audit` are exposed so a test can inspect every column written.
 *
 * `{ atomic: true }` adds upsertSecretAudited / deleteSecretAudited with the
 * all-or-nothing contract of store-pg.js's one-statement CTEs: the change is
 * undone when the audit insert throws. They call `adapter.insertAudit`, so a
 * test that replaces insertAudit fails the pair. Without it the store takes
 * its compensating-rollback path.
 *
 * `replaceCipherAudited` (the rekey sweep's one-statement update + audit, as
 * store-pg.js replaceCipherAudited) is always present, and `statements`
 * lists every cipher-replacing statement issued, by name, so a test can show a
 * rekey is ONE statement and not an update followed by an audit insert.
 */
function createMemoryAdapter(opts = {}) {
  const rows = new Map();
  const audit = [];
  const statements = [];
  const stepUps = [];
  const history = [];
  let stepUpSeq = 0;
  function swapCipher(name, from, c) {
    const r = rows.get(name);
    if (!r || r.keyVersion !== from) return false;
    rows.set(name, { ...r, ...c });
    return true;
  }
  const adapter = {
    rows,
    audit,
    statements,
    stepUps,
    history,
    async listSecrets() { return [...rows.values()].map((r) => ({ ...r })).sort((a, b) => (a.name < b.name ? -1 : 1)); },
    async getSecret(name) { return rows.has(name) ? { ...rows.get(name) } : null; },
    async upsertSecret(s) {
      const prev = rows.get(s.name);
      const keep = prev && prev.fingerprint === s.fingerprint;
      rows.set(s.name, { ...s, lastVerifiedAt: keep ? prev.lastVerifiedAt : null, liveness: keep ? prev.liveness : null });
    },
    async deleteSecret(name) { return rows.delete(name); },
    async replaceCipher(name, from, c) {
      statements.push('replaceCipher');
      return swapCipher(name, from, c);
    },
    /** One statement: swap the cipher and insert the audit row, or neither. false = nothing matched, nothing written. */
    async replaceCipherAudited(name, from, c, row) {
      statements.push('replaceCipherAudited');
      const before = rows.has(name) ? { ...rows.get(name) } : null;
      if (!swapCipher(name, from, c)) return false;
      try {
        await adapter.insertAudit(row);
      } catch (err) {
        rows.set(name, before);
        throw err;
      }
      return true;
    },
    async setLiveness(name, liveness, at) {
      const r = rows.get(name);
      if (!r) return false;
      rows.set(name, { ...r, liveness, lastVerifiedAt: at });
      return true;
    },
    async lastAudit() { return audit.length ? { hash: audit[audit.length - 1].hash } : null; },
    async insertAudit(r) {
      if (audit.some((a) => a.prevHash === r.prevHash)) throw Object.assign(new Error('duplicate'), { code: '23505' });
      audit.push({ id: audit.length + 1, ...r });
    },
    async listAudit(limit) { return audit.slice().reverse().slice(0, limit || 50).map((a) => ({ ...a })); },
    async allAudit() { return audit.map((a) => ({ ...a })); },
    async listAuditFor(name, limit) { return audit.filter((a) => a.name === name).reverse().slice(0, limit || 50).map((a) => ({ ...a })); },
    async countStepUp(key, since) { return stepUps.filter((s) => s.key === key && s.at > since).length; },
    async listStepUp(key, since, limit) {
      return stepUps.filter((s) => s.key === key && s.at > since).map((s) => s.at).sort().slice(0, limit || 200);
    },
    async recordStepUp(key, at) { stepUpSeq += 1; stepUps.push({ id: stepUpSeq, key, at }); return stepUpSeq; },
    async removeStepUp(id) { const i = stepUps.findIndex((s) => s.id === id); if (i >= 0) stepUps.splice(i, 1); },
    async claimStepUp(key, at) {
      if (/^(used|esc):/.test(key) && stepUps.some((s) => s.key === key)) return false;
      stepUpSeq += 1; stepUps.push({ id: stepUpSeq, key, at });
      return true;
    },
    async sessionCreatedAt(jti) { return (opts.sessions && opts.sessions[jti]) || null; },
    async pushHistory(row, by, at) {
      if (opts.failHistory) throw new Error('history down');
      if (history.some((h) => h.name === row.name && h.iv === row.iv)) return;
      history.push({ id: history.length + 1, name: row.name, ciphertext: row.ciphertext, iv: row.iv, tag: row.tag, keyVersion: row.keyVersion, fingerprint: row.fingerprint, replacedAt: at, replacedBy: by });
    },
    async pruneHistory(name, keep) {
      const mine = history.filter((h) => h.name === name).sort((a, b) => b.id - a.id).slice(keep);
      for (const h of mine) history.splice(history.indexOf(h), 1);
    },
    async listHistory(name, limit) { return history.filter((h) => h.name === name).sort((a, b) => b.id - a.id).slice(0, limit || 10).map((h) => ({ ...h })); },
    async getHistory(name, id) { const h = history.find((x) => x.name === name && x.id === id); return h ? { ...h } : null; },
    async allHistory() { return history.map((h) => ({ ...h })); },
    async replaceHistoryCipher(id, from, c) {
      const h = history.find((x) => x.id === id);
      if (!h || h.keyVersion !== from) return false;
      Object.assign(h, c);
      return true;
    },
  };
  /** Run `change` then the audit insert; any throw puts the row back as it was. */
  async function together(name, change, row) {
    const had = rows.has(name);
    const prev = had ? { ...rows.get(name) } : null;
    try {
      await change();
      await adapter.insertAudit(row);
      return true;
    } catch (err) {
      if (had) rows.set(name, prev);
      else rows.delete(name);
      throw err;
    }
  }
  if (opts.atomic) {
    adapter.upsertSecretAudited = (s, row) => together(s.name, () => adapter.upsertSecret(s), row);
    adapter.deleteSecretAudited = async (name, row) => (rows.has(name) ? together(name, () => adapter.deleteSecret(name), row) : false);
  }
  return adapter;
}

module.exports = { createMemoryAdapter };
