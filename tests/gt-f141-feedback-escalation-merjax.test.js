'use strict';

/**
 * GT-F.141 control-pair tests: feedback & false-positive escalation files on
 * Merjax `ccantynz/gatetest` through HostBridge using a GateTest vault secret
 * (ADR-007), deduplicates open issues, and reports NOT CHECKED when unset.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { HostBridge, NotImplemented } = require('../src/core/host-bridge');
const { GluecronBridge: MerjaxBridge } = require('../src/core/gluecron-bridge'); // retired-ok: canonical HostBridge module and class name
const esc = require('../website/app/lib/feedback-escalation');
const catalogue = require('../website/app/lib/env-catalogue');

const HOST_KEY = 'gluecron'; // retired-ok: HostBridge registry key for Merjax
const LEGACY_FEEDBACK_ENV = 'GLUECRON_FEEDBACK_TOKEN'; // retired-ok: compatibility env alias
const LEGACY_TOKEN_ENV = 'GLUECRON_TOKEN'; // retired-ok: compatibility env alias
const VALID_TOKEN = 'glc_' + '9f8e7d6c'.repeat(8); // test fixture, not a credential
const ALT_TOKEN = 'glc_' + '1a2b3c4d'.repeat(8); // test fixture, not a credential

function startFakeMerjaxServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
      const { status, data } = handler(req, body);
      const out = Buffer.from(JSON.stringify(data));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': out.length });
      res.end(out);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ baseUrl: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((done) => server.close(done)) });
  }));
}

describe('GT-F.141: FEEDBACK_REPO, HostBridge contract, and ADR-007 vault token resolution', () => {
  it('targets ccantynz/gatetest on the Merjax HostBridge, never crclabs-hq/GateTest or api.github.com', () => {
    assert.deepEqual(esc.FEEDBACK_REPO, { owner: 'ccantynz', repo: 'gatetest' });
    assert.equal(esc.FEEDBACK_HOST, HOST_KEY);
    for (const rel of ['website/app/lib/feedback-escalation.js', 'src/core/feedback-escalation.js', 'src/core/host-bridge-issues.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.doesNotMatch(src, /api\.github\.com/, `${rel} must not name api.github.com`);
      assert.doesNotMatch(src, /crclabs-hq/, `${rel} must not name crclabs-hq`);
    }
    const issuesHelper = require('../src/core/host-bridge-issues');
    assert.equal(issuesHelper.hasIssueEndpoint(HOST_KEY), true);
    assert.equal(issuesHelper.hasIssueEndpoint('github'), false);
    assert.equal(issuesHelper.issuePathFor('github', 'a', 'b'), null);
    assert.equal(
      issuesHelper.joinBaseUrl('https://merjax.com/subpath/', '/api/v3/repos/ccantynz/gatetest/issues').toString(),
      'https://merjax.com/subpath/api/v3/repos/ccantynz/gatetest/issues',
    );
  });

  it('HostBridge defines abstract issue primitives and the Merjax bridge implements them', async () => {
    const base = new HostBridge();
    await assert.rejects(() => base.getIssue('ccantynz', 'gatetest', 1), (e) => e instanceof NotImplemented && e.method === 'getIssue');
    await assert.rejects(() => base.createIssue('ccantynz', 'gatetest', { title: 't' }), (e) => e instanceof NotImplemented && e.method === 'createIssue');
    await assert.rejects(() => base.addIssueComment('ccantynz', 'gatetest', 1, 'b'), (e) => e instanceof NotImplemented && e.method === 'addIssueComment');
    const bridge = esc.createFeedbackBridge({ token: VALID_TOKEN, baseUrl: 'https://merjax.com' });
    assert.ok(bridge instanceof MerjaxBridge);
    assert.equal(bridge.hostName, HOST_KEY);
    for (const m of ['getIssue', 'createIssue', 'addIssueComment']) assert.equal(typeof bridge[m], 'function');
  });

  it('resolves vault token precedence and rejects empty / placeholder values', () => {
    assert.deepEqual(esc.resolveFeedbackToken({ MERJAX_FEEDBACK_TOKEN: VALID_TOKEN, MERJAX_API_TOKEN: ALT_TOKEN }), { token: VALID_TOKEN, source: 'MERJAX_FEEDBACK_TOKEN' });
    assert.deepEqual(esc.resolveFeedbackToken({ [LEGACY_FEEDBACK_ENV]: VALID_TOKEN }), { token: VALID_TOKEN, source: 'MERJAX_FEEDBACK_TOKEN' });
    assert.deepEqual(esc.resolveFeedbackToken({ MERJAX_API_TOKEN: ALT_TOKEN }), { token: ALT_TOKEN, source: 'MERJAX_API_TOKEN' });
    assert.deepEqual(esc.resolveFeedbackToken({ [LEGACY_TOKEN_ENV]: ALT_TOKEN }), { token: ALT_TOKEN, source: 'MERJAX_TOKEN' });
    for (const bad of [{}, { MERJAX_FEEDBACK_TOKEN: '   ' }, { MERJAX_FEEDBACK_TOKEN: 'glc_...' }, { MERJAX_FEEDBACK_TOKEN: 'placeholder' }]) {
      assert.deepEqual(esc.resolveFeedbackToken(bad), { token: null, source: null });
    }
    assert.ok(catalogue.OPTIONAL.includes('MERJAX_FEEDBACK_TOKEN'));
    assert.ok(catalogue.OPTIONAL_WHY.MERJAX_FEEDBACK_TOKEN);
    assert.deepEqual(catalogue.ALIASES.MERJAX_FEEDBACK_TOKEN, [LEGACY_FEEDBACK_ENV]);
  });
});

describe('GT-F.141: positive control — creates issue through Merjax HostBridge on ccantynz/gatetest', () => {
  it('routes through real Merjax HostBridge HTTP transport to /api/v3/repos/ccantynz/gatetest/issues', async () => {
    const srv = await startFakeMerjaxServer((req) => (req.method === 'POST' && req.url === '/api/v3/repos/ccantynz/gatetest/issues'
      ? { status: 201, data: { number: 314, html_url: 'https://merjax.com/ccantynz/gatetest/issues/314' } }
      : { status: 404, data: { message: 'unexpected route' } }));
    try {
      const event = { surface: 'finding', tier: 'quick', rating: 'down', rule: 'security:sql-injection', text: 'security:sql-injection reported wrong on src/db.js', scanId: 'scn_42', page: '/scan/status' };
      const outcome = await esc.escalate({
        decision: esc.escalationDecision(event),
        event,
        rowId: '77',
        env: { MERJAX_FEEDBACK_TOKEN: VALID_TOKEN, MERJAX_BASE_URL: srv.baseUrl },
      });
      assert.deepEqual(outcome, { status: 'escalated', checked: true, escalated: true, kind: 'issue', issueNumber: 314, ref: 'https://merjax.com/ccantynz/gatetest/issues/314' });
      assert.equal(srv.calls.length, 1);
      assert.equal(srv.calls[0].method, 'POST');
      assert.equal(srv.calls[0].url, '/api/v3/repos/ccantynz/gatetest/issues');
      assert.equal(srv.calls[0].headers.authorization, `Bearer ${VALID_TOKEN}`);
      assert.equal(srv.calls[0].body.title, 'Possible false positive: security:sql-injection');
      assert.deepEqual(srv.calls[0].body.labels, ['false-positive']);
      assert.match(srv.calls[0].body.body, /Rule: `security:sql-injection`/);
    } finally {
      await srv.close();
    }
  });
});

describe('GT-F.141: dedupe control — repeat report comments on open issue instead of duplicating', () => {
  it('creates on first report, comments on second while open, and opens fresh issue once closed', async () => {
    const issues = new Map();
    const comments = [];
    let nextNumber = 100;
    class RecordingBridge extends HostBridge {
      static get hostName() { return HOST_KEY; }
      constructor() { super(); this.token = VALID_TOKEN; this.calls = []; }
      async getIssue(owner, repo, issueNumber) {
        this.calls.push({ op: 'getIssue', owner, repo, issueNumber });
        const hit = issues.get(issueNumber);
        if (!hit) { const err = new Error('not found'); err.statusCode = 404; throw err; }
        return hit;
      }
      async createIssue(owner, repo, opts) {
        this.calls.push({ op: 'createIssue', owner, repo, opts });
        const number = nextNumber++;
        const rec = { number, state: 'open', ...opts, html_url: `https://merjax.com/${owner}/${repo}/issues/${number}` };
        issues.set(number, rec);
        return rec;
      }
      async addIssueComment(owner, repo, issueNumber, body) {
        this.calls.push({ op: 'addIssueComment', owner, repo, issueNumber, body });
        const c = { issueNumber, body, html_url: `https://merjax.com/${owner}/${repo}/issues/${issueNumber}#comment-${comments.length + 1}` };
        comments.push(c);
        return c;
      }
    }

    const bridge = new RecordingBridge();
    const fpEvent = { surface: 'finding', tier: 'standard', rating: 'down', rule: 'security:eval', text: 'security:eval reported wrong on src/a.js', scanId: 'scn_1', page: '/scan/status' };
    const first = await esc.escalate({ decision: esc.escalationDecision(fpEvent, null), event: fpEvent, rowId: '1', bridge });
    assert.equal(first.kind, 'issue');
    assert.equal(first.issueNumber, 100);

    const stillOpen = await esc.isIssueOpen({ bridge, issueNumber: 100 });
    assert.equal(stillOpen, true);
    const second = await esc.escalate({ decision: esc.escalationDecision(fpEvent, { issueNumber: 100 }), event: fpEvent, rowId: '2', bridge });
    assert.equal(second.kind, 'comment');
    assert.equal(second.issueNumber, 100);
    assert.equal(issues.size, 1, 'dedupe must not open a second issue');
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /Reported again/);

    issues.get(100).state = 'closed';
    assert.equal(await esc.isIssueOpen({ bridge, issueNumber: 100 }), false);
    const third = await esc.escalate({ decision: esc.escalationDecision(fpEvent, null), event: fpEvent, rowId: '3', bridge });
    assert.equal(third.kind, 'issue');
    assert.equal(third.issueNumber, 101);
    assert.equal(issues.size, 2);
    for (const c of bridge.calls) assert.deepEqual([c.owner, c.repo], ['ccantynz', 'gatetest']);
  });
});

describe('GT-F.141: negative / honesty control — unset token reports NOT CHECKED with zero outbound calls', () => {
  const event = { surface: 'web', tier: 'preview', rating: 'down', text: 'wrong finding on /pricing', rule: null, scanId: 'scn_99', page: '/web' };

  it('returns status: not_checked, checked: false, escalated: false with non-empty reason and zero network calls', async () => {
    let called = 0;
    const fetchImpl = async () => { called += 1; return { status: 201, json: async () => ({ number: 1 }) }; };
    const r = await esc.escalate({ decision: esc.escalationDecision(event), event, rowId: '5', env: {}, fetchImpl });
    assert.deepEqual(r, { status: 'not_checked', checked: false, escalated: false, reason: 'no git host credential configured' });
    assert.equal(await esc.isIssueOpen({ env: {}, fetchImpl, issueNumber: 42 }), false);
    const rNull = await esc.escalate({ decision: esc.escalationDecision(event), event, rowId: '6', token: null, fetchImpl });
    assert.equal(rNull.status, 'not_checked');
    assert.equal(rNull.checked, false);
    const rBridge = await esc.escalate({ decision: esc.escalationDecision(event), event, rowId: '7', bridge: new MerjaxBridge({ token: null, fetchImpl }) });
    assert.equal(rBridge.status, 'not_checked');
    assert.equal(rBridge.checked, false);
    assert.equal(called, 0, 'must never make an outbound call when token is unset');
  });

  it('POST /api/feedback stores the event and surfaces escalation: not_checked (HTTP 200) instead of failing', () => {
    const route = fs.readFileSync(path.join(ROOT, 'website/app/api/feedback/route.ts'), 'utf8');
    assert.match(route, /const auth = resolveFeedbackToken\(\);/);
    assert.match(route, /if \(!auth\.token\)\s*\{[\s\S]*?status:\s*"not_checked",\s*checked:\s*false,\s*escalated:\s*false/);
    assert.match(route, /escalation:\s*outcome\.status/);
    assert.match(route, /checked:\s*outcome\.checked/);
    assert.doesNotMatch(route, /githubCallbackToken/);
    assert.doesNotMatch(route, /api\.github\.com/);
    assert.match(route, /redactForLog/);
    assert.match(route, /try\s*\{\s*await markEscalated\(/);
  });

  it('hardens against malformed 201 issue numbers, placeholder tokens, non-positive ids, and 5xx retries', async () => {
    const srv500 = await startFakeMerjaxServer(() => ({ status: 500, data: { message: 'boom' } }));
    try {
      const r500 = await esc.escalate({
        decision: esc.escalationDecision(event),
        event,
        rowId: '8',
        env: { MERJAX_FEEDBACK_TOKEN: VALID_TOKEN, MERJAX_BASE_URL: srv500.baseUrl },
        timeoutMs: 2000,
      });
      assert.equal(r500.status, 'not_checked');
      assert.equal(r500.checked, false);
      assert.equal(srv500.calls.length, 1, 'noRetry must fail fast on 500 without retrying POST');
    } finally {
      await srv500.close();
    }

    const malformed = await esc.escalate({
      decision: esc.escalationDecision(event),
      event,
      rowId: '9',
      token: VALID_TOKEN,
      baseUrl: 'https://merjax.com',
      fetchImpl: async () => ({ status: 201, json: async () => ({ number: 0 }) }),
    });
    assert.equal(malformed.status, 'not_checked');
    assert.equal(malformed.escalated, false);

    assert.equal(esc.createFeedbackBridge({ token: 'placeholder' }), null);
    assert.equal(esc.createFeedbackBridge({ token: '   ' }), null);
    assert.equal(await esc.isIssueOpen({ token: VALID_TOKEN, issueNumber: 0, fetchImpl: async () => { throw new Error('should not call'); } }), false);
    assert.equal(await esc.isIssueOpen({ token: VALID_TOKEN, issueNumber: -3, fetchImpl: async () => { throw new Error('should not call'); } }), false);
    const rPlaceholderBridge = await esc.escalate({
      decision: esc.escalationDecision(event),
      event,
      rowId: '10',
      bridge: new MerjaxBridge({ token: 'placeholder', fetchImpl: async () => { throw new Error('should not call'); } }),
    });
    assert.equal(rPlaceholderBridge.status, 'not_checked');
    assert.equal(rPlaceholderBridge.reason, 'no git host credential configured');
  });
});
