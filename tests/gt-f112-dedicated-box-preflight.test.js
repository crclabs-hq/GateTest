'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  evaluateBoxEnvPreflight,
  parseDbFingerprintText,
  compareDbFingerprints,
  auditBoxCutoverReadiness,
} = require('../src/core/dedicated-box-preflight');

const STRONG_PWD = 'LocalBoxPass918273!';
const MASTER_KEY = 'a'.repeat(40);
const BASE_REQUIRED = ['DATABASE_URL', 'GATETEST_SECRETS_MASTER_KEY', 'CRON_SECRET', 'SESSION_SECRET'];

const makeCleanEnv = (overrides = {}) => ({
  DATABASE_URL: `postgresql://gtapp:${STRONG_PWD}@127.0.0.1:5432/gatetest`,
  GATETEST_SECRETS_MASTER_KEY: MASTER_KEY,
  CRON_SECRET: 'cron-secret-value-2026',
  SESSION_SECRET: 'session-secret-value-2026',
  ...overrides,
});

const makeFingerprint = (overrides = {}) => ({
  schemaVersion: '20261102_01',
  extensions: ['pgcrypto', 'uuid-ossp'],
  tables: {
    'public.scans': { rowCount: 420, maxId: 9001, checksum: '8b1a9953c4611296a827abf8c47804d7' },
    'public.audit_log': { rowCount: 88, maxId: 512, checksum: 'e4d909c290d0fb1ca068ffaddf22cbd0' },
  },
  ...overrides,
});

describe('GT-F.112 evaluateBoxEnvPreflight', () => {
  it('passes on complete ADR-009 loopback env and never leaks raw secrets', () => {
    const envMap = makeCleanEnv();
    const res = evaluateBoxEnvPreflight({ envMap, requiredVars: BASE_REQUIRED, forbiddenSharedHosts: ['shared161.internal'] });
    assert.strictEqual(res.status, 'PASSED');
    assert.deepStrictEqual(res.missingVars, []);
    assert.deepStrictEqual(res.violations, []);
    assert.strictEqual(res.dbHostRedacted, '127.0.0.1');
    const wire = JSON.stringify(res);
    assert.ok(!wire.includes(STRONG_PWD) && !wire.includes(MASTER_KEY) && !wire.includes(envMap.SESSION_SECRET));
  });

  it('passes on non-loopback DB with sslmode=verify-full and on unix-socket peer auth', () => {
    const remoteUrl = `postgres://gtapp:${STRONG_PWD}@db-primary.internal.example.com:5432/gatetest?sslmode=verify-full`;
    const remote = evaluateBoxEnvPreflight({ envMap: makeCleanEnv({ DATABASE_URL: remoteUrl }), requiredVars: BASE_REQUIRED });
    assert.strictEqual(remote.status, 'PASSED');
    assert.strictEqual(remote.dbHostRedacted, '***.example.com');
    assert.ok(!JSON.stringify(remote).includes('db-primary'));

    const sock = evaluateBoxEnvPreflight({ envMap: makeCleanEnv({ DATABASE_URL: 'postgresql:///gatetest?host=/var/run/postgresql' }), requiredVars: BASE_REQUIRED });
    assert.strictEqual(sock.status, 'PASSED');
    assert.strictEqual(sock.dbHostRedacted, 'unix-socket');
  });

  it('blocks missing/blank required vars and invalid DATABASE_URL schemes', () => {
    const missing = evaluateBoxEnvPreflight({ envMap: makeCleanEnv({ CRON_SECRET: '  ', SESSION_SECRET: '' }), requiredVars: BASE_REQUIRED });
    assert.strictEqual(missing.status, 'BLOCKED');
    assert.deepStrictEqual(missing.missingVars, ['CRON_SECRET', 'SESSION_SECRET']);

    for (const bad of ['mysql://gtapp:LongPassword1234@127.0.0.1/db', 'not-a-url', 'postgresql:///gatetest']) {
      const res = evaluateBoxEnvPreflight({ envMap: makeCleanEnv({ DATABASE_URL: bad }), requiredVars: BASE_REQUIRED });
      assert.strictEqual(res.status, 'BLOCKED');
      assert.ok(res.violations.some((v) => v.code === 'invalid-database-url'), bad);
    }
  });

  it('blocks forbidden shared-box hosts (exact and subdomain)', () => {
    const forbidden = ['box161.internal', '10.20.30.161'];
    for (const host of ['box161.internal', 'pg.box161.internal', '10.20.30.161']) {
      const url = `postgresql://gtapp:${STRONG_PWD}@${host}:5432/gatetest?sslmode=require`;
      const res = evaluateBoxEnvPreflight({ envMap: makeCleanEnv({ DATABASE_URL: url }), requiredVars: BASE_REQUIRED, forbiddenSharedHosts: forbidden });
      assert.strictEqual(res.status, 'BLOCKED');
      assert.ok(res.violations.some((v) => v.code === 'forbidden-shared-host'), host);
    }
  });

  it('blocks non-loopback DB hosts without strong SSL/TLS mode', () => {
    for (const suffix of ['', '?sslmode=disable', '?sslmode=prefer']) {
      const url = `postgresql://gtapp:${STRONG_PWD}@db.dedicated.example.com:5432/gatetest${suffix}`;
      const res = evaluateBoxEnvPreflight({ envMap: makeCleanEnv({ DATABASE_URL: url }), requiredVars: BASE_REQUIRED });
      assert.strictEqual(res.status, 'BLOCKED');
      assert.ok(res.violations.some((v) => v.code === 'insecure-db-ssl'), suffix);
    }
  });

  it('blocks weak, default, or short DB passwords without echoing them', () => {
    for (const weak of ['postgres', 'password', 'changeme', 'short11char', 'gtapp']) {
      const url = `postgresql://gtapp:${weak}@127.0.0.1:5432/gatetest`;
      const res = evaluateBoxEnvPreflight({ envMap: makeCleanEnv({ DATABASE_URL: url }), requiredVars: BASE_REQUIRED });
      assert.strictEqual(res.status, 'BLOCKED');
      assert.ok(res.violations.some((v) => v.code === 'weak-db-password'), weak);
      if (weak !== 'password') assert.ok(!JSON.stringify(res).includes(weak), `must not leak ${weak}`);
    }
  });

  it('returns honest NOT CHECKED on missing inputs and never reads process.env directly', () => {
    assert.strictEqual(evaluateBoxEnvPreflight({ envMap: null, requiredVars: BASE_REQUIRED }).status, 'NOT CHECKED');
    assert.strictEqual(evaluateBoxEnvPreflight({ envMap: makeCleanEnv(), requiredVars: [] }).status, 'NOT CHECKED');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'dedicated-box-preflight.js'), 'utf8');
    assert.doesNotMatch(src, /process\.env\b/);
  });
});

describe('GT-F.112 compareDbFingerprints', () => {
  it('passes when source and target fingerprints match identically', () => {
    const res = compareDbFingerprints(makeFingerprint(), makeFingerprint());
    assert.strictEqual(res.status, 'PASSED');
    assert.deepStrictEqual(res.missingTables, []);
    assert.deepStrictEqual(res.mismatchedTables, []);
    assert.deepStrictEqual(res.violations, []);
  });

  it('round-trips db-fingerprint.sh TSV output with positive and mismatch controls', () => {
    const raw = 'public.scans\t420\t8b1a9953c4611296a827abf8c47804d7\npublic.audit_log\t0\tempty\n';
    const src = parseDbFingerprintText(raw);
    assert.strictEqual(compareDbFingerprints(src, parseDbFingerprintText(raw)).status, 'PASSED');
    const diff = parseDbFingerprintText(raw.replace('8b1a9953c4611296a827abf8c47804d7', 'deadbeefdeadbeefdeadbeefdeadbeef'));
    const bad = compareDbFingerprints(src, diff);
    assert.strictEqual(bad.status, 'BLOCKED');
    assert.ok(bad.violations.some((v) => v.code === 'checksum-mismatch'));
  });

  it('blocks missing tables, schemaVersion mismatch, row-count deficit, checksum mismatch, and missing extensions', () => {
    const src = makeFingerprint();
    const rMissing = compareDbFingerprints(src, makeFingerprint({ tables: { 'public.scans': src.tables['public.scans'] } }));
    assert.strictEqual(rMissing.status, 'BLOCKED');
    assert.deepStrictEqual(rMissing.missingTables, ['public.audit_log']);

    assert.ok(compareDbFingerprints(src, makeFingerprint({ schemaVersion: '20261101_00' })).violations.some((v) => v.code === 'schema-version-mismatch'));

    const deficit = makeFingerprint({ tables: { ...src.tables, 'public.scans': { ...src.tables['public.scans'], rowCount: 419 } } });
    const rDeficit = compareDbFingerprints(src, deficit, { requireExactRowCounts: false });
    assert.strictEqual(rDeficit.status, 'BLOCKED');
    assert.ok(rDeficit.violations.some((v) => v.code === 'row-count-deficit'));

    const badHash = makeFingerprint({ tables: { ...src.tables, 'public.audit_log': { ...src.tables['public.audit_log'], checksum: '0000' } } });
    assert.ok(compareDbFingerprints(src, badHash).violations.some((v) => v.code === 'checksum-mismatch'));
    assert.ok(compareDbFingerprints(src, makeFingerprint({ extensions: ['pgcrypto'] })).violations.some((v) => v.code === 'missing-extensions'));
  });

  it('enforces requireExactRowCounts true vs false for surplus rows (control pair)', () => {
    const src = { tables: { 'public.scans': { rowCount: 100 } } };
    const tgt = { tables: { 'public.scans': { rowCount: 105 } } };
    assert.strictEqual(compareDbFingerprints(src, tgt, { requireExactRowCounts: true }).status, 'BLOCKED');
    assert.strictEqual(compareDbFingerprints(src, tgt, { requireExactRowCounts: false }).status, 'PASSED');
  });

  it('returns honest NOT CHECKED when either fingerprint is null, missing tables, or empty', () => {
    assert.strictEqual(compareDbFingerprints(null, makeFingerprint()).status, 'NOT CHECKED');
    assert.strictEqual(compareDbFingerprints(makeFingerprint(), null).status, 'NOT CHECKED');
    assert.strictEqual(compareDbFingerprints({ tables: {} }, makeFingerprint()).status, 'NOT CHECKED');
    assert.strictEqual(compareDbFingerprints(makeFingerprint(), { schemaVersion: '1' }).status, 'NOT CHECKED');
  });
});

describe('GT-F.112 auditBoxCutoverReadiness', () => {
  it('passes only when all four cutover gates are PASSED', () => {
    const envPreflight = evaluateBoxEnvPreflight({ envMap: makeCleanEnv(), requiredVars: BASE_REQUIRED });
    const dbFingerprintDiff = compareDbFingerprints(makeFingerprint(), makeFingerprint());
    const res = auditBoxCutoverReadiness({ envPreflight, dbFingerprintDiff, backupsVerified: true, rollbackTested: true });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.ready, true);
    assert.deepStrictEqual(res.reasons, []);
  });

  it('enforces fail-closed precedence BLOCKED > NOT CHECKED > PASSED', () => {
    const mixed = auditBoxCutoverReadiness({ envPreflight: { status: 'PASSED' }, dbFingerprintDiff: { status: 'BLOCKED' }, backupsVerified: null, rollbackTested: true });
    assert.strictEqual(mixed.status, 'BLOCKED');
    assert.strictEqual(mixed.ready, false);
    assert.deepStrictEqual(mixed.blockedChecks, ['dbFingerprintDiff']);
    assert.deepStrictEqual(mixed.notCheckedChecks, ['backupsVerified']);

    const incomplete = auditBoxCutoverReadiness({ envPreflight: { status: 'PASSED' }, dbFingerprintDiff: { status: 'PASSED' }, backupsVerified: true, rollbackTested: undefined });
    assert.strictEqual(incomplete.status, 'NOT CHECKED');
    assert.strictEqual(incomplete.ready, false);

    assert.strictEqual(auditBoxCutoverReadiness({ envPreflight: 'UNKNOWN', dbFingerprintDiff: 'PASSED', backupsVerified: true, rollbackTested: true }).status, 'BLOCKED');
    assert.strictEqual(auditBoxCutoverReadiness(null).status, 'NOT CHECKED');
  });
});
