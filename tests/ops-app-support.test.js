'use strict';

/**
 * GateTest Ops app: the Support tab, read from the rebuilt support agent's
 * tables (website/app/lib/support/store.js). Control pairs:
 *   - agent off  -> the disabled message, ZERO database calls
 *   - agent on   -> tickets and stats, by read-only statements only
 *   - agent on, database error -> notChecked with the reason, never an empty inbox
 *   - no customer e-mail or message text in any alert or push payload
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { NOW, createFakeSql, pairPhone, headersOf, makeSource, store, guarded } = require('./ops-app-helpers');
const { buildSupport, DISABLED } = require('../website/app/lib/ops-app/support');
const alerts = require('../website/app/lib/ops-app/alerts');
const { supportAgentEnabled } = require('../website/app/lib/support/chat-handler');

const ON = { GATETEST_SUPPORT_AGENT_ENABLED: '1' };
const EMAIL = 'jane@customer.example';
const BODY = 'My card was charged twice, please refund order 4471';
const HOURS_AGO = (h) => new Date(NOW.getTime() - h * 3600000);

/** A sql that answers the support tables from `data` and records every statement; anything else goes to the ops fake. */
function supportSql(data = {}) {
  const base = createFakeSql();
  const supportCalls = [];
  const sql = async (strings, ...v) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    if (!/support_conversations|support_messages/.test(text)) return base(strings, ...v);
    supportCalls.push(text);
    if (data.fail) throw new Error(data.fail);
    if (/^SELECT c\.id, c\.ticket_status/.test(text)) return data.tickets || [];
    if (/^SELECT ticket_status, COUNT/.test(text)) return data.ticketCounts || [];
    if (/^SELECT rating, COUNT/.test(text)) return data.ratings || [];
    throw new Error(`support fake: unhandled statement ${text.slice(0, 80)}`);
  };
  sql.db = base.db;
  sql.supportCalls = supportCalls;
  return sql;
}

const filed = { id: 'sc_aaaaaaaaaaaaaaaaaaaaaa', ticket_status: 'filed', at: HOURS_AGO(2), contact_email: EMAIL, first_message: BODY };
const failed = { id: 'sc_bbbbbbbbbbbbbbbbbbbbbb', ticket_status: 'failed', at: HOURS_AGO(30).toISOString(), contact_email: null, first_message: null };

describe('GET /support: the agent is off', () => {
  it('says exactly that and makes zero database calls (flag unset, empty, "0", " 1 ", "true")', async () => {
    for (const flag of [undefined, '', '0', ' 1 ', '01', 'true']) {
      const sql = supportSql({ tickets: [filed] });
      const env = flag === undefined ? {} : { GATETEST_SUPPORT_AGENT_ENABLED: flag };
      const out = await buildSupport({ sql, env, now: NOW });
      assert.deepEqual(out, { tickets: [], stats: null, notChecked: ['support agent disabled (GATETEST_SUPPORT_AGENT_ENABLED off)'] }, `flag ${JSON.stringify(flag)}`);
      assert.equal(sql.supportCalls.length, 0);
      assert.equal(sql.db.queries.length, 0, 'no statement of any kind');
    }
    assert.deepEqual(DISABLED, ['support agent disabled (GATETEST_SUPPORT_AGENT_ENABLED off)']);
  });

  it('the flag is the chat handler\'s own definition, not a second one', () => {
    assert.equal(supportAgentEnabled(ON), true);
    assert.equal(supportAgentEnabled({}), false);
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'ops-app', 'support.js'), 'utf8');
    assert.ok(/require\('\.\.\/support\/chat-handler'\)/.test(src));
    assert.ok(!/=== '1'/.test(src), 'the exact-match rule lives in chat-handler.js only');
  });
});

describe('GET /support: the agent is on', () => {
  it('maps conversations with a filed ticket to tickets, and counts the last 30 days', async () => {
    const sql = supportSql({
      tickets: [filed, failed],
      ticketCounts: [{ ticket_status: 'filed', n: 4 }, { ticket_status: 'failed', n: 1 }],
      ratings: [{ rating: 'up', n: 6 }, { rating: 'down', n: 2 }],
    });
    const out = await buildSupport({ sql, env: ON, now: NOW });
    assert.equal(out.notChecked, undefined);
    assert.deepEqual(out.tickets[0], { id: filed.id, email: EMAIL, summary: BODY, status: 'open', createdAt: HOURS_AGO(2).toISOString() });
    assert.deepEqual(out.tickets[1], { id: failed.id, email: null, summary: null, status: 'failed', createdAt: failed.at });
    assert.deepEqual(out.stats, { windowDays: 30, csatUp: 6, csatDown: 2, openTickets: 4, failedTickets: 1 });
  });

  it('no data yet is zero counts and an empty list, not notChecked (the read worked)', async () => {
    const out = await buildSupport({ sql: supportSql({}), env: ON, now: NOW });
    assert.deepEqual(out, { tickets: [], stats: { windowDays: 30, csatUp: 0, csatDown: 0, openTickets: 0, failedTickets: 0 } });
  });

  it('only reads: every statement is a SELECT (no schema creation, no prune, no delete)', async () => {
    const sql = supportSql({ tickets: [filed] });
    await buildSupport({ sql, env: ON, now: NOW });
    assert.ok(sql.supportCalls.length >= 3);
    for (const text of sql.supportCalls) assert.match(text, /^SELECT /);
    assert.ok(!sql.supportCalls.some((t) => /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i.test(t)));
  });

  it('truncates the first message to 200 characters', async () => {
    const out = await buildSupport({ sql: supportSql({ tickets: [{ ...filed, first_message: 'x'.repeat(500) }] }), env: ON, now: NOW });
    assert.equal(out.tickets[0].summary.length, 200);
  });
});

describe('GET /support: the agent is on but unreadable', () => {
  it('a database error is notChecked with the reason, never an empty inbox or zeros', async () => {
    const out = await buildSupport({ sql: supportSql({ fail: 'relation "support_conversations" does not exist' }), env: ON, now: NOW });
    assert.deepEqual(out.tickets, []);
    assert.equal(out.stats, null);
    assert.equal(out.notChecked.length, 1);
    assert.match(out.notChecked[0], /^support-store: .*does not exist/);
  });
});

describe('no customer data in alerts or pushes', () => {
  const KEY = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const P8 = KEY.privateKey.export({ format: 'pem', type: 'pkcs8' });
  const ENV = { ...ON, CRON_SECRET: 's3cret-value', APNS_KEY_P8: P8, APNS_KEY_ID: 'ABC123DEFG', APNS_TEAM_ID: 'TEAM123456' };

  function fakeHttp2() {
    const requests = [];
    return {
      requests,
      connect() {
        const session = new EventEmitter();
        session.close = () => {};
        session.request = (headers) => {
          const req = new EventEmitter();
          req.setTimeout = () => {};
          req.close = () => {};
          req.end = (body) => {
            requests.push({ headers, body });
            setImmediate(() => { req.emit('response', { ':status': 200 }); req.emit('end'); });
          };
          return req;
        };
        return session;
      },
    };
  }

  it('the ticket alert body is fixed text and the public alert drops everything else', () => {
    const [a] = alerts.computeAlerts({ now: NOW, tickets: [{ id: filed.id, status: 'open', email: EMAIL, summary: BODY, createdAt: NOW.toISOString() }] });
    assert.equal(a.kind, 'ticket_opened');
    assert.equal(a.body, 'Open the app to read it.');
    const wire = JSON.stringify([a, alerts.publicAlert(a)]);
    assert.ok(!wire.includes(EMAIL) && !wire.includes('charged twice'));
  });

  it('end to end: a filed ticket in the store pushes one alert, and the whole APNs payload has no e-mail or message text', async () => {
    const sql = supportSql({ tickets: [filed] });
    const phone = await pairPhone(sql);
    await store.setApnsToken(sql, phone.deviceId, 'a'.repeat(64), 'production');
    const http2 = fakeHttp2();
    const deps = {
      env: ENV, sql, http2, webBase: 'https://gluecron.test', stamp: { commit: 'b'.repeat(40) }, lastPullDeploy: { result: 'deployed', at: NOW.toISOString() },
      source: makeSource({ main: [{ sha: 'b'.repeat(40), date: NOW.toISOString() }], runs: [], merged: [] }),
    };
    const out = await guarded.alertsTick({ sql, headers: headersOf({ authorization: 'Bearer s3cret-value' }), method: 'POST', path: '/api/admin/app/alerts/tick', rawBody: '', now: NOW, deps });
    assert.equal(out.status, 200);
    assert.equal(out.body.sent, 1, 'ticket_opened');
    assert.equal(http2.requests.length, 1);
    const wire = JSON.stringify(http2.requests);
    assert.ok(wire.includes('New support ticket'));
    for (const secret of [EMAIL, 'charged twice', 'refund', '4471', 'customer.example']) assert.ok(!wire.includes(secret), `payload leaked ${secret}`);
    assert.ok(!JSON.stringify(out.body).includes(EMAIL), 'the tick answer carries none either');
  });

  it('with the agent off the tick pushes no ticket alert and says the check was skipped', async () => {
    const sql = supportSql({ tickets: [filed] });
    const http2 = fakeHttp2();
    const deps = {
      env: { ...ENV, GATETEST_SUPPORT_AGENT_ENABLED: undefined }, sql, http2, webBase: 'https://gluecron.test', stamp: { commit: 'b'.repeat(40) }, lastPullDeploy: { result: 'deployed', at: NOW.toISOString() },
      source: makeSource({ main: [{ sha: 'b'.repeat(40), date: NOW.toISOString() }], runs: [], merged: [] }),
    };
    const out = await guarded.alertsTick({ sql, headers: headersOf({ authorization: 'Bearer s3cret-value' }), method: 'POST', path: '/api/admin/app/alerts/tick', rawBody: '', now: NOW, deps });
    assert.equal(out.body.considered, 0);
    assert.ok(out.body.notChecked.includes('ticket_opened: support agent disabled (GATETEST_SUPPORT_AGENT_ENABLED off)'));
    assert.equal(sql.supportCalls.length, 0);
    assert.equal(http2.requests.length, 0);
  });
});

describe('the dead support-store module is gone', () => {
  it('nothing under website/app requires lib/support-store or injects loadSupportStore', () => {
    const root = path.join(__dirname, '..', 'website', 'app');
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.next') walk(p); continue; }
        if (!/\.(js|ts|tsx|mjs)$/.test(e.name)) continue;
        if (/@\/app\/lib\/support-store|\.\/support-store['"]|loadSupportStore/.test(fs.readFileSync(p, 'utf8'))) hits.push(path.relative(root, p));
      }
    };
    walk(root);
    assert.deepEqual(hits, []);
  });
});
