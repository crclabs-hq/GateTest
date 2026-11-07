'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ledger = require('./helpers/schema-ledger');

const ROOT = path.resolve(__dirname, '..');
const { ensureSchema } = require('../website/app/lib/ops-app/schema');

test.beforeEach(() => ledger.at(1));
test.afterEach(() => ledger.reset());

test('ops-app schema: a current schema proceeds, issuing no query of its own', async () => {
  let queries = 0;
  const sql = async () => { queries += 1; return []; };
  await ensureSchema(sql);
  assert.equal(queries, 0);
});

test('ops-app schema: behind the migration runner rejects schema_not_checked, zero queries', async () => {
  ledger.at(0);
  let queries = 0;
  const sql = async () => { queries += 1; return []; };
  await assert.rejects(() => ensureSchema(sql), (e) => e.code === 'schema_not_checked');
  assert.equal(queries, 0);
});

test('ops-app schema: an unreadable ledger rejects schema_not_checked (never a quiet success)', async () => {
  ledger.unreadable();
  await assert.rejects(() => ensureSchema(async () => []), (e) => e.code === 'schema_not_checked');
});

test('ops-app schema: no DDL in the source; the baseline owns the five tables and the audit index', () => {
  const src = fs.readFileSync(path.join(ROOT, 'website/app/lib/ops-app/schema.js'), 'utf8');
  assert.doesNotMatch(src, /CREATE\s+TABLE|CREATE\s+INDEX/i);
  assert.match(src, /assertSchema\(1\)/);
  const baseline = fs.readFileSync(path.join(ROOT, 'website/migrations/schema/0001_baseline.sql'), 'utf8');
  for (const t of ['ops_app_pairing_codes', 'ops_app_devices', 'ops_app_nonces', 'ops_app_audit', 'ops_app_alert_state']) {
    assert.match(baseline, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\b`), t);
  }
  assert.match(baseline, /CREATE INDEX IF NOT EXISTS idx_ops_app_audit_at ON ops_app_audit \(at DESC\)/);
});
