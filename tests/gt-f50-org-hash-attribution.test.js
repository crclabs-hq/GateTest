'use strict';

// GT-F.50: scan_findings.org_hash, opaque org attribution so rule demotions get distinct orgs.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');
const schemaLedger = require('./helpers/schema-ledger');
const { orgHashFor } = require('../src/core/scan-telemetry-org-hash');
const { exportRuleNoiseSnapshot } = require('../scripts/ops/export-rule-noise-snapshot');

const KEY = 'test-session-secret';
const OPAQUE = /^org_[0-9a-f]{64}$/;
const RULE = [{ id: 'seo:title-empty', fired: 2, silenced: 1 }];

function loadStore(inserts) {
  const sql = async (strings, ...vals) => { inserts.push({ text: strings.join('?'), vals }); return []; };
  return loadTsRoute('app/lib/scan-telemetry-store.ts', {
    './db': { getDb: () => sql },
    './api-error': { loggedFailure: (_s, _e, r) => r },
  });
}
const record = { source: 'website', suite: 'quick', gateStatus: 'PASSED', durationMs: 5, moduleCount: 1, totalErrors: 0, totalWarnings: 0, modules: [{ name: 'seo', errors: 0, warnings: 0, soft: 0, status: 'ok' }], rules: RULE };

describe('orgHashFor', () => {
  it('is opaque, case-insensitive and keyed; no key or no owner is null', () => {
    const h = orgHashFor('Acme-Corp', { SESSION_SECRET: KEY });
    assert.match(h, OPAQUE);
    assert.ok(!h.includes('acme'));
    assert.equal(h, orgHashFor('acme-corp', { SESSION_SECRET: KEY }));
    assert.notEqual(h, orgHashFor('acme-corp', { SESSION_SECRET: 'other' }));
    assert.equal(orgHashFor('acme', {}), null);
    assert.equal(orgHashFor('', { SESSION_SECRET: KEY }), null);
  });
});

describe('recordScanBatch org attribution', () => {
  beforeEach(() => { process.env.DATABASE_URL = 'postgres://x'; process.env.SESSION_SECRET = KEY; });
  afterEach(() => { schemaLedger.reset(); delete process.env.SESSION_SECRET; });

  it('hosted ingest writes an opaque org_hash that never holds the raw owner', async () => {
    schemaLedger.at(22);
    const inserts = [];
    const out = await loadStore(inserts).recordScanBatch([record], { org: 'Acme-Corp' });
    assert.equal(out.ok, true, out.reason);
    assert.match(inserts[0].text, /org_hash/);
    const written = inserts[0].vals[inserts[0].vals.length - 1];
    assert.match(written, OPAQUE);
    assert.ok(!JSON.stringify(inserts[0].vals).toLowerCase().includes('acme'));
  });

  it('control: no owner, no key, or a schema behind 0022 stores NULL / the legacy insert', async () => {
    schemaLedger.at(22);
    let ins = [];
    await loadStore(ins).recordScanBatch([record]);
    assert.equal(ins[0].vals[ins[0].vals.length - 1], null);
    delete process.env.SESSION_SECRET;
    ins = [];
    await loadStore(ins).recordScanBatch([record], { org: 'acme' });
    assert.equal(ins[0].vals[ins[0].vals.length - 1], null);
    process.env.SESSION_SECRET = KEY;
    schemaLedger.at(21);
    ins = [];
    const out = await loadStore(ins).recordScanBatch([record], { org: 'acme' });
    assert.equal(out.ok, true);
    assert.doesNotMatch(ins[0].text, /org_hash/);
  });
});

describe('exporter and migration', () => {
  it('a scan_findings table with org_hash exports attributed rows', async () => {
    const org = orgHashFor('acme', { SESSION_SECRET: KEY });
    const cols = ['id', 'ts', 'rules', 'org_hash'].map((column_name) => ({ column_name }));
    const sql = { query: async (t) => (t.includes('information_schema') ? cols : [{ id: 1, ts: '2026-12-01T00:00:00Z', org, rules: RULE }]) };
    const res = await exportRuleNoiseSnapshot({ dryRun: true }, { sql });
    assert.equal(res.exportedRows, 1);
    assert.equal(res.unattributedRows, 0);
  });

  it('migration 0022 is idempotent and adds org_hash', () => {
    const body = fs.readFileSync(path.join(__dirname, '..', 'website', 'migrations', 'schema', '0022_scan_findings_org_hash.sql'), 'utf8');
    assert.match(body, /ADD COLUMN IF NOT EXISTS org_hash TEXT/);
  });
});
