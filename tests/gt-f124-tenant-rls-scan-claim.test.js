'use strict';

/** GT-F.124 control-pair unit tests for per-transaction tenant RLS in website/app/lib/scan-claim.js. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const claim = require('../website/app/lib/scan-claim');
const { MAX_TENANT_ID_LENGTH } = require('../website/app/lib/tenant-rls');
const { verifyTransactionTenantScoping } = require('../src/core/db-rls-verifier');

const ROOT = path.resolve(__dirname, '..');
const SAMPLE_CLAIM = claim.claimFromResult({
  scanId: 'scn_0123456789abcdef01',
  repo_url: 'https://github.com/expressjs/express',
  scannedAt: '2026-10-08T09:00:00.000Z',
  healthScore: 91,
  grade: 'A',
  blockingCount: 0,
  warningCount: 1,
  totalIssues: 1,
  modules: [{ name: 'syntax' }],
  totalModules: 1,
  coverage: { wallMs: 420 },
  gradeSummary: '0 blocking, 1 warning',
});

function makeTxSql(answer = () => []) {
  const recorded = [];
  let txCount = 0;
  const sql = (strings, ...values) => ({
    text: strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ''), ''),
    values,
  });
  sql.transaction = async (queriesOrFn) => {
    txCount += 1;
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(sql) : queriesOrFn;
    return queries.map((q) => {
      recorded.push(q);
      return answer(q.text, q.values);
    });
  };
  return { sql, recorded, txCount: () => txCount };
}

describe('GT-F.124 scan-claim: per-transaction tenant RLS controls', () => {
  it('positive control: save and state run inside sql.transaction with transaction-local set_config(..., true)', async () => {
    const { sql, recorded, txCount } = makeTxSql((text) => (text.includes('SELECT id FROM scans') ? [{ id: 'x' }] : []));
    const store = claim.createClaimStore(sql);

    const saved = await store.save(SAMPLE_CLAIM, '  Alice@Example.com  ');
    assert.deepEqual(saved, { ok: true, id: claim.claimRowId(SAMPLE_CLAIM.scanId, 'alice@example.com') });
    assert.equal(txCount(), 1);
    assert.equal(recorded.length, 2);
    assert.match(recorded[0].text, /set_config\('app\.tenant_id',\s*\$1,\s*true\)/);
    assert.match(recorded[0].text, /set_config\('app\.rls_enforce',\s*\$2,\s*true\)/);
    assert.deepEqual(recorded[0].values, ['alice@example.com', 'strict']);
    assert.match(recorded[1].text, /^INSERT INTO scans\b/);
    assert.equal(recorded[1].values[2], 'alice@example.com');

    const audit = verifyTransactionTenantScoping(recorded[0].text);
    assert.equal(audit.status, 'passed');
    assert.equal(audit.scopedStatements, 1);
    assert.deepEqual(audit.violations, []);

    const st = await store.state(SAMPLE_CLAIM.scanId, '  ALICE@EXAMPLE.COM ');
    assert.equal(st, 'saved');
    assert.equal(txCount(), 2);
    assert.equal(recorded.length, 4);
    assert.deepEqual(recorded[2].values, ['alice@example.com', 'strict']);
    assert.match(recorded[3].text, /^SELECT id FROM scans WHERE id = \$1 AND LOWER\(customer_email\) = \$2 LIMIT 1$/);
    assert.deepEqual(recorded[3].values, [claim.claimRowId(SAMPLE_CLAIM.scanId, 'alice@example.com'), 'alice@example.com']);
  });

  it('negative control: rejects empty, non-string, control-char, overlong, and non-email tenants without touching DB', async () => {
    const { sql, recorded, txCount } = makeTxSql(() => [{ id: 'unexpected' }]);
    const store = claim.createClaimStore(sql);
    const badEmails = [
      '',
      '   ',
      null,
      undefined,
      42,
      {},
      'not-an-email',
      'alice@example.com\0',
      'alice@example.com\n',
      'alice\r@example.com',
      'alice\t@example.com',
      'alice\x1b@example.com',
      'alice\x7f@example.com',
      `${'a'.repeat(MAX_TENANT_ID_LENGTH)}@example.com`,
    ];
    for (const bad of badEmails) {
      assert.deepEqual(await store.save(SAMPLE_CLAIM, bad), { ok: false, reason: 'no_email' }, `save(${JSON.stringify(bad)})`);
      assert.equal(await store.state(SAMPLE_CLAIM.scanId, bad), 'not_saved', `state(${JSON.stringify(bad)})`);
    }
    assert.equal(txCount(), 0, 'invalid tenant identifiers must fail closed before opening any transaction');
    assert.equal(recorded.length, 0);
  });

  it('negative control: fails closed when sql lacks .transaction() and never executes an unscoped query', async () => {
    let rawInvoked = false;
    const rawSqlOnly = () => {
      rawInvoked = true;
      return Promise.resolve([{ id: 'leaked' }]);
    };
    for (const badSql of [null, undefined, {}, rawSqlOnly]) {
      const store = claim.createClaimStore(badSql);
      assert.deepEqual(await store.save(SAMPLE_CLAIM, 'alice@example.com'), { ok: false, reason: 'db_unavailable' });
      assert.equal(await store.state(SAMPLE_CLAIM.scanId, 'alice@example.com'), 'cannot_tell');
    }
    assert.equal(rawInvoked, false, 'non-transactional sql must never execute unscoped statements');
  });

  it('source invariant: scan-claim.js wires tenant-rls and never issues session-level SET', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website', 'app', 'lib', 'scan-claim.js'), 'utf8');
    assert.match(src, /require\(['"]\.\/tenant-rls['"]\)/);
    assert.match(src, /\bnormalizeTenantId\(/);
    assert.match(src, /\bwithTenantQuery\(/);
    assert.doesNotMatch(src, /set_config\([^)]*false/i);
    assert.doesNotMatch(src, /\bSET\s+(?:SESSION\s+)?app\.tenant_id/i);
  });
});
