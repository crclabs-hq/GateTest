'use strict';

/**
 * An in-memory stand-in for the Neon tagged-template `sql`, implementing the
 * statements the Ops app issues WITH their real semantics (single-use code,
 * expiry, unique nonce, revoke), so tests exercise behaviour rather than
 * replaying canned rows. Not a *.test.js file: the runner does not run it.
 * Unknown statements throw, so a new query cannot go untested by accident.
 */

function createFakeSql() {
  const db = { codes: new Map(), devices: new Map(), nonces: new Map(), audit: [], alerts: new Map(), usage: [], queries: [] };
  let fail = false;

  const sql = async (strings, ...v) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    db.queries.push({ text, values: v });
    if (fail) throw new Error('database down');
    if (/^(CREATE TABLE|CREATE INDEX|CREATE UNIQUE INDEX|ALTER TABLE)/i.test(text)) return [];

    if (/^INSERT INTO ops_app_pairing_codes/.test(text)) {
      db.codes.set(v[0], { created_by: v[1], created_at: v[2], expires_at: v[3], used_at: null });
      return [];
    }
    if (/^UPDATE ops_app_pairing_codes SET used_at/.test(text)) {
      const row = db.codes.get(v[1]);
      if (!row || row.used_at !== null || !(row.expires_at > v[2])) return [];
      row.used_at = v[0];
      return [{ code_hash: v[1] }];
    }
    if (/^SELECT COUNT\(\*\)::int AS n FROM ops_app_audit/.test(text)) {
      return [{ n: db.audit.filter((a) => a.action === 'pair' && a.outcome !== 'ok' && a.at > v[0]).length }];
    }
    if (/^INSERT INTO ops_app_devices/.test(text)) {
      db.devices.set(v[0], { id: v[0], name: v[1], public_key: v[2], token_hash: v[3], created_at: v[4], token_expires_at: v[5], last_seen_at: null, revoked_at: null, apns_token: null, apns_environment: null });
      return [];
    }
    if (/^SELECT id, name, public_key FROM ops_app_devices WHERE token_hash/.test(text)) {
      return [...db.devices.values()].filter((d) => d.token_hash === v[0] && !d.revoked_at && d.token_expires_at > v[1]);
    }
    if (/^UPDATE ops_app_devices SET last_seen_at/.test(text)) { db.devices.get(v[1]).last_seen_at = v[0]; return []; }
    if (/^INSERT INTO ops_app_nonces/.test(text)) {
      const k = `${v[0]}|${v[1]}`;
      if (db.nonces.has(k)) return [];
      db.nonces.set(k, { expires_at: v[2] });
      return [{ nonce: v[1] }];
    }
    if (/^DELETE FROM ops_app_nonces/.test(text)) {
      for (const [k, n] of db.nonces) if (n.expires_at < v[0]) db.nonces.delete(k);
      return [];
    }
    if (/^SELECT id, name, created_at, last_seen_at, revoked_at/.test(text)) {
      return [...db.devices.values()].map((d) => ({ ...d, push_registered: d.apns_token !== null }));
    }
    if (/^UPDATE ops_app_devices SET revoked_at/.test(text)) {
      const d = db.devices.get(v[1]);
      if (!d || d.revoked_at) return [];
      d.revoked_at = v[0]; d.apns_token = null;
      return [{ id: d.id }];
    }
    if (/^UPDATE ops_app_devices SET apns_token = \?, apns_environment/.test(text)) {
      const d = db.devices.get(v[2]);
      if (d && !d.revoked_at) { d.apns_token = v[0]; d.apns_environment = v[1]; }
      return [];
    }
    if (/^UPDATE ops_app_devices SET apns_token = NULL WHERE id/.test(text)) { db.devices.get(v[0]).apns_token = null; return []; }
    if (/^SELECT id, apns_token, apns_environment FROM ops_app_devices/.test(text)) {
      return [...db.devices.values()].filter((d) => !d.revoked_at && d.token_expires_at > v[0] && d.apns_token !== null);
    }
    if (/^INSERT INTO ops_app_audit/.test(text)) {
      db.audit.push({ at: v[0], device_id: v[1], action: v[2], target: v[3], outcome: v[4], detail: v[5] });
      return [];
    }
    if (/^INSERT INTO ops_app_alert_state/.test(text)) {
      const [key, at] = [v[0], v[1]];
      const cur = db.alerts.get(key);
      if (!cur) { db.alerts.set(key, at); return [{ alert_key: key }]; }
      if (/DO UPDATE/.test(text) && cur < v[2]) { db.alerts.set(key, at); return [{ alert_key: key }]; }
      return [];
    }
    if (/^DELETE FROM ops_app_alert_state/.test(text)) { db.alerts.delete(v[0]); return []; }
    if (/COALESCE\(suite/.test(text)) return db.usage.map((u) => ({ meter: u.suite, model_tier: u.model_tier, usd: u.usd }));
    if (/FROM usage_events/.test(text)) {
      const usd = db.usage.reduce((n, u) => n + u.usd, 0);
      return db.usage.length ? [{ day: '2026-10-22', surface: 'api', key_owner: 'gatetest', events: db.usage.length, modules_run: 0, findings_total: 0, findings_blocking: 0, ai_calls: 0, tokens_in: 0, tokens_out: 0, usd_estimated: usd }] : [];
    }
    throw new Error(`fake sql: unhandled statement: ${text.slice(0, 100)}`);
  };
  sql.db = db;
  sql.failNext = (on = true) => { fail = on; };
  return sql;
}

module.exports = { createFakeSql };
