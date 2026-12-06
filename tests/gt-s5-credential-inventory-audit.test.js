'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const {
  detectValueLeak, auditCredentialInventory, buildIncidentRevocationChecklist,
} = require('../src/core/credential-inventory-audit');

const ROOT = path.resolve(__dirname, '..');
const NOW = '2026-12-01';

const makeEntry = (overrides = {}) => ({
  name: 'APP_WEBHOOK_SECRET', purpose: 'verifies inbound webhook signatures',
  scope: 'one webhook endpoint', ttl: '90 days', ipRestricted: true,
  owner: 'Ops', lastRotated: '2026-11-15', where: 'vault', ...overrides,
});

describe('auditCredentialInventory: schema, coverage, and three-state honesty', () => {
  it('passes cleanly on valid, covered, recently rotated credentials', () => {
    const inv = {
      credentials: [
        makeEntry({ name: 'SVC_TOKEN', where: 'vault', ipRestricted: true }),
        makeEntry({ name: 'DB_CONN', where: 'env file', ipRestricted: false }),
        makeEntry({ name: 'PKG_TOKEN', where: 'Merjax repo secret', ipRestricted: 'unsupported' }),
        makeEntry({ name: 'BOX_READ_FILE', where: 'box', ipRestricted: 'unknown' }),
      ],
    };
    const res = auditCredentialInventory(inv, {
      requiredSecretNames: ['SVC_TOKEN', 'DB_CONN', 'PKG_TOKEN', 'BOX_READ_FILE'], now: NOW, maxRotationAgeDays: 90,
    });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.totalCredentials, 4);
    assert.deepEqual(res.missingSecrets, []);
    assert.deepEqual(res.valueLeakViolations, []);
    assert.deepEqual(res.schemaViolations, []);
    assert.deepEqual(res.rotationDue, []);
  });

  it('blocks on missing fields, duplicate names, invalid where/ipRestricted/lastRotated', () => {
    const missingField = makeEntry({ name: 'NO_TTL' });
    delete missingField.ttl;
    const inv = {
      credentials: [
        missingField,
        makeEntry({ name: 'DUP_KEY', where: 'cloud-bucket', ipRestricted: 'maybe', lastRotated: '2026-02-30' }),
        makeEntry({ name: 'DUP_KEY', lastRotated: 'not-a-date' }),
        null,
      ],
    };
    const res = auditCredentialInventory(inv, { now: NOW });
    assert.equal(res.status, 'BLOCKED');
    const reasons = res.schemaViolations.map((v) => `${v.field}:${v.reason}`);
    for (const expected of [
      'ttl:missing-field', 'where:invalid-where', 'ipRestricted:invalid-ip-restricted',
      'lastRotated:invalid-date', 'name:duplicate-name', 'null:entry-not-object',
    ]) assert.ok(reasons.includes(expected), expected);
  });

  it('blocks when requiredSecretNames are missing from inventory', () => {
    const inv = { credentials: [makeEntry({ name: 'PRESENT_KEY' })] };
    const res = auditCredentialInventory(inv, {
      requiredSecretNames: ['PRESENT_KEY', 'MISSING_KEY_A', 'MISSING_KEY_B'], now: NOW,
    });
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual(res.missingSecrets, ['MISSING_KEY_A', 'MISSING_KEY_B']);
  });

  it('returns NOT CHECKED for invalid inventory, empty unchecked inventory, or invalid clock/age', () => {
    for (const bad of [null, undefined, {}, { credentials: 'nope' }, { credentials: [] }]) {
      assert.equal(auditCredentialInventory(bad, { now: NOW }).status, 'NOT CHECKED');
    }
    const valid = { credentials: [makeEntry()] };
    assert.equal(auditCredentialInventory(valid, { now: 'bad-date' }).status, 'NOT CHECKED');
    assert.equal(auditCredentialInventory(valid, { now: NOW, maxRotationAgeDays: -1 }).status, 'NOT CHECKED');
  });
});

describe('auditCredentialInventory: value-leak control pairs and rotation honesty', () => {
  it('blocks on pasted PEM, URL password, provider prefixes, and long runs without echoing secrets', () => {
    const pem = ['-----BEGIN ', 'RSA PRIVATE ', 'KEY-----'].join('');
    const skTok = ['sk-ant-api03-', 'a'.repeat(24)].join('');
    const ghTok = ['ghp_', 'b'.repeat(24)].join('');
    const awsTok = ['AK', 'IA', '1234567890ABCDEF'].join('');
    const dbUrl = 'postgres://app:hunter22@db.internal/prod';
    const rawRun = 'z'.repeat(44);
    const inv = {
      credentials: [
        makeEntry({ name: 'PEM_LEAK', purpose: pem }),
        makeEntry({ name: 'SK_LEAK', scope: `leaked ${skTok}` }),
        makeEntry({ name: 'GH_LEAK', owner: ghTok }),
        makeEntry({ name: 'AWS_LEAK', ttl: awsTok }),
        makeEntry({ name: 'URL_LEAK', purpose: dbUrl }),
        makeEntry({ name: 'RUN_LEAK', scope: rawRun }),
      ],
    };
    const res = auditCredentialInventory(inv, { now: NOW });
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.valueLeakViolations.length, 6);
    const wire = JSON.stringify(res);
    for (const secret of [pem, skTok, ghTok, awsTok, dbUrl, rawRun]) {
      assert.ok(!wire.includes(secret), 'audit report must never echo secret values');
    }
  });

  it('stays quiet on normal descriptive inventory prose', () => {
    const cleanStrings = [
      'granular, may publish both packages; bypasses 2FA (ADR-015 section 1)',
      'full secret key; a restricted rk_ key with minimum scope is planned',
      'GateTest-generated random value; no provider',
      'https://docs.example.com/security/rotation',
      'default /etc/gatetest/ci-read.token',
    ];
    for (const text of cleanStrings) assert.equal(detectValueLeak(text), null, text);
  });

  it('reports never-rotated and overdue credentials honestly without hiding them', () => {
    const inv = {
      credentials: [
        makeEntry({ name: 'FRESH_KEY', lastRotated: '2026-10-15' }),
        makeEntry({ name: 'STALE_KEY', lastRotated: '2026-07-01' }),
        makeEntry({ name: 'NEVER_KEY', lastRotated: null }),
      ],
    };
    const res = auditCredentialInventory(inv, { now: NOW, maxRotationAgeDays: 90 });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.rotationDue.length, 2);
    assert.deepEqual(res.rotationDue.map((r) => [r.name, r.reason, r.ageDays]), [
      ['STALE_KEY', 'rotation-overdue', 153],
      ['NEVER_KEY', 'never-rotated', null],
    ]);
    assert.equal(auditCredentialInventory(inv, { now: NOW, maxRotationAgeDays: 90, failOnRotationDue: true }).status, 'BLOCKED');
  });
});

describe('buildIncidentRevocationChecklist: prioritization, filtering, redaction', () => {
  it('prioritizes P0 > P1 > P2, filters to affected scope, and redacts poisoned metadata', () => {
    const leaked = ['ghp_', 'c'.repeat(24)].join('');
    const inv = {
      credentials: [
        makeEntry({ name: 'SCOPED_HOOK', where: 'vault', ipRestricted: true, lastRotated: '2026-11-20' }),
        makeEntry({ name: 'PUBLISH_TOKEN', where: 'Merjax repo secret', ipRestricted: false, owner: leaked }),
        makeEntry({ name: 'VAULT_MASTER_KEY', where: 'env file', scope: 'whole vault', owner: 'Craig' }),
        makeEntry({ name: 'UNRELATED_BOX', where: 'box', owner: 'Ops' }),
      ],
    };
    const res = buildIncidentRevocationChecklist(inv, {
      affectedWhere: ['env file', 'Merjax repo secret'], affectedNames: ['SCOPED_HOOK'],
    });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.count, 3);
    assert.deepEqual(res.steps.map((s) => [s.order, s.priority, s.name]), [
      [1, 'P0', 'VAULT_MASTER_KEY'], [2, 'P1', 'PUBLISH_TOKEN'], [3, 'P2', 'SCOPED_HOOK'],
    ]);
    assert.equal(res.steps[1].owner, '[REDACTED]');
    assert.ok(!JSON.stringify(res).includes(leaked));
  });

  it('returns NOT CHECKED when inventory is invalid or no affected scope is given', () => {
    assert.equal(buildIncidentRevocationChecklist(null, { affectedWhere: ['vault'] }).status, 'NOT CHECKED');
    assert.equal(buildIncidentRevocationChecklist({ credentials: [makeEntry()] }, {}).status, 'NOT CHECKED');
  });
});

describe('real repository smoke check: docs/ops/credential-inventory.json', () => {
  it('audits the committed credential inventory and builds a real incident checklist', () => {
    const realInv = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/ops/credential-inventory.json'), 'utf8'));
    const audit = auditCredentialInventory(realInv, {
      requiredSecretNames: ['DATABASE_URL', 'SESSION_SECRET', 'NPM_TOKEN'], now: '2026-12-05', maxRotationAgeDays: 90,
    });
    assert.equal(audit.status, 'PASSED');
    assert.ok(audit.totalCredentials >= 40, `expected >= 40 credentials, got ${audit.totalCredentials}`);
    assert.deepEqual(audit.schemaViolations, []);
    assert.deepEqual(audit.valueLeakViolations, []);
    assert.deepEqual(audit.missingSecrets, []);
    assert.ok(audit.rotationDue.length > 0, 'real inventory has unrotated entries reported honestly');

    const checklist = buildIncidentRevocationChecklist(realInv, { affectedWhere: ['env file', 'box'] });
    assert.equal(checklist.status, 'PASSED');
    assert.ok(checklist.count >= 5);
    assert.equal(checklist.steps[0].priority, 'P0');
  });
});
