'use strict';
// A newer head supersedes an older queued one. The SQL is proven on a real PostgreSQL in
// tests/heavy/scan-queue-real-postgres.test.js. Here: only the webhooks opt in, it is one
// statement, and the host is told NOTHING (Merjax's hook has no neutral status: `pending`
// holds, `error` triggers a re-request loop on a dead head, anything else is stored failed).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { enqueueScan } = require('../website/app/lib/scan-queue-store.js');

const lib = (f) => fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', f), 'utf8');
const SHA = 'a'.repeat(40);

function fakeSql() {
  const calls = [];
  const sql = async (strings, ...values) => { calls.push({ text: strings.join('?'), values }); return [{ id: 1, superseded: 0 }]; };
  sql.calls = calls;
  return sql;
}

describe('supersede is opt-in, one statement, and silent toward the host', () => {
  it('fires: supersedes:true marks the row supersedable and arms the supersede clause', async () => {
    const sql = fakeSql();
    await enqueueScan({ eventId: 'e', repository: 'o/r', sha: SHA, pullRequestNumber: 3, host: 'github', supersedes: true, sql });
    assert.equal(sql.calls.length, 1, 'insert and supersede are one statement');
    assert.match(sql.calls[0].text, /lower\(q\.repository\) = lower\(/);
    assert.ok(sql.calls[0].values.includes(true), 'supersede armed');
    assert.ok(sql.calls[0].values.some((v) => typeof v === 'string' && v.includes('"supersedable":true')));
  });

  it('quiet: default (estate sweep, onboarding), the api host and a flagged api row never arm it', async () => {
    for (const o of [{ host: 'github' }, { host: 'gluecron', triggeredBy: 'estate-sweep' }, { host: 'api', supersedes: true }]) {
      const sql = fakeSql();
      await enqueueScan({ eventId: 'e', repository: 'o/r', sha: SHA, ref: 'refs/heads/b', sql, ...o });
      assert.ok(!sql.calls[0].values.includes(true), JSON.stringify(o));
      assert.ok(!sql.calls[0].values.some((v) => typeof v === 'string' && v.includes('supersedable')), JSON.stringify(o));
    }
  });

  it('only the two webhooks opt in; estate sweep and onboarding do not', () => {
    assert.match(lib('github-events.js'), /supersedes: true/);
    assert.match(lib('events-push.js'), /supersedes: typeof sentEventId/);
    assert.doesNotMatch(lib('estate-sweep.js'), /supersedes/);
    assert.doesNotMatch(lib('onboarding.js'), /supersedes/);
  });

  it('events-push opts in only for a sender-supplied eventId; a derived id is never supersedable', () => {
    assert.match(lib('events-push.js'), /supersedes: typeof sentEventId === 'string'/);
    assert.doesNotMatch(lib('scan-queue-store.js'), /:superseded:/, 'event_id is never renamed');
  });

  it('the worker sends no superseded callback: no notifier exists and the store hands none out', () => {
    assert.doesNotMatch(lib('scan-worker.js'), /superseded/i);
    assert.equal(require('../website/app/lib/scan-queue-store.js').claimSupersededNotices, undefined);
  });
});
