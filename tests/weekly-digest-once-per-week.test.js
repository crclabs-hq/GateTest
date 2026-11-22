'use strict';

// A double fire of the weekly digest (Persistent catch-up plus a manual run) must not double-send,
// and mail goes only to subscriptions that carry an address. The mailer is a stub: no real mail.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const schemaLedger = require('./helpers/schema-ledger');

const ROOT = path.join(__dirname, '..');
const mailerPath = require.resolve('../website/app/lib/digest-mailer');
const sent = [];
let mailOk = true;
require.cache[mailerPath] = {
  id: mailerPath, filename: mailerPath, loaded: true,
  exports: { sendDigestEmail: async ({ to }) => { sent.push(to); return mailOk ? { ok: true } : { ok: false, error: 'stub failure' }; } },
};
const { runWeeklyDigests, isoWeekKey } = require('../website/app/lib/weekly-digest');

function fakeDb(subs) {
  const claims = new Set();
  const sql = async (strings, ...vals) => {
    const text = strings.join('?');
    if (text.includes('FROM   continuous_subscriptions')) return subs;
    if (text.includes('INSERT INTO digest_sends')) {
      const k = `${vals[0]}|${vals[1]}`;
      if (claims.has(k)) return [];
      claims.add(k);
      return [{ repo_url: vals[0] }];
    }
    if (text.includes('DELETE FROM digest_sends')) { claims.delete(`${vals[0]}|${vals[1]}`); return []; }
    return [];
  };
  sql.claims = claims;
  return sql;
}

describe('weekly digest: once per ISO week, opted-in only', () => {
  let slack;
  beforeEach(() => { schemaLedger.at(7); sent.length = 0; mailOk = true; slack = process.env.SLACK_WEBHOOK_URL; delete process.env.SLACK_WEBHOOK_URL; });
  afterEach(() => { schemaLedger.reset(); if (slack !== undefined) process.env.SLACK_WEBHOOK_URL = slack; });

  const subs = [
    { repo_url: 'host/a/one', customer_email: 'a@example.test', slack_webhook_url: null },
    { repo_url: 'host/a/two', customer_email: null, slack_webhook_url: null },
  ];

  test('a second run the same week sends nothing; the first sent to the address only', async () => {
    const sql = fakeDb(subs);
    const first = await runWeeklyDigests(sql, new Date('2026-11-23T08:00:00Z'));
    assert.equal(first.sent, 1);
    assert.equal(first.skipped, 1, 'a subscription with no address is not mailed');
    assert.deepEqual(sent, ['a@example.test']);
    const second = await runWeeklyDigests(sql, new Date('2026-11-23T08:05:00Z'));
    assert.equal(second.sent, 0);
    assert.equal(second.alreadySent, 1);
    assert.equal(sent.length, 1, 'the double fire mailed nobody');
  });

  test('control: the next ISO week sends again', async () => {
    const sql = fakeDb(subs);
    await runWeeklyDigests(sql, new Date('2026-11-23T08:00:00Z'));
    const next = await runWeeklyDigests(sql, new Date('2026-11-30T08:00:00Z'));
    assert.equal(next.sent, 1);
    assert.equal(sent.length, 2);
  });

  test('a failed delivery gives the claim back, so the next fire retries it', async () => {
    const sql = fakeDb(subs);
    mailOk = false;
    const bad = await runWeeklyDigests(sql, new Date('2026-11-23T08:00:00Z'));
    assert.equal(bad.failed, 1);
    assert.equal(sql.claims.size, 0);
    mailOk = true;
    const retry = await runWeeklyDigests(sql, new Date('2026-11-23T09:00:00Z'));
    assert.equal(retry.sent, 1);
  });

  test('a database behind migration 0007 is not checked, never a silent send', async () => {
    schemaLedger.at(6);
    await assert.rejects(() => runWeeklyDigests(fakeDb(subs), new Date('2026-11-23T08:00:00Z')), (e) => e.code === 'schema_not_checked');
    assert.equal(sent.length, 0);
  });

  test('isoWeekKey: year boundaries follow ISO 8601', () => {
    assert.equal(isoWeekKey(new Date('2026-11-23T08:00:00Z')), '2026-W48');
    assert.equal(isoWeekKey(new Date('2026-01-01T00:00:00Z')), '2026-W01');
    assert.equal(isoWeekKey(new Date('2027-01-01T00:00:00Z')), '2026-W53');
  });
});

describe('weekly digest driver: the box timer, not a Merjax workflow', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  test('the unit pair hits /api/digest through tick.sh (CRON_SECRET bearer); the stalled workflow is gone', () => {
    assert.match(read('scripts/deploy/systemd/gatetest-digest.service'), /tick\.sh \/api\/digest$/m);
    assert.match(read('scripts/deploy/systemd/gatetest-digest.timer'), /^OnCalendar=Mon \*-\*-\* 08:00:00 UTC$/m);
    assert.equal(fs.existsSync(path.join(ROOT, '.gluecron/workflows/digest-weekly.yml')), false);
    assert.match(read('website/app/api/digest/route.ts'), /isAuthorisedTick/);
  });
});
