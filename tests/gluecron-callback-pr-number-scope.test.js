// Merjax attaches a gate row to a PR only when the callback carries `pullRequestNumber`
// (878 rows in 24 h had none), and a lead read the whole-repo engineMeta.gateStatus
// BLOCKED as the verdict. Control pairs: a PR sends its number, a push sends null; a cut
// scan with pre-existing blockers scopes its whole-repo figures.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const cb = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'gluecron-callback.js'));
const SHA = 'a'.repeat(40);
const ENV = { GLUECRON_CALLBACK_URL: 'https://host.example.test/api/hooks/gatetest', GLUECRON_CALLBACK_SECRET: 'tok' };
const RESULT = { modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, duration: 5, status: 'complete' };
const base = { repository: 'o/r', sha: SHA, scanResult: RESULT };

describe('pullRequestNumber', () => {
  it('a PR scan sends its number; a push sends null (control pair)', () => {
    assert.strictEqual(cb.buildGluecronPayload({ ...base, pullRequestNumber: 412 }).pullRequestNumber, 412);
    assert.strictEqual(cb.buildGluecronPayload({ ...base, pullRequestNumber: null }).pullRequestNumber, null);
    assert.strictEqual(cb.buildGluecronPayload(base).pullRequestNumber, null);
  });
  it('a database string is an integer on the wire; junk is null, never invented', () => {
    assert.strictEqual(cb.buildGluecronPayload({ ...base, pullRequestNumber: '7' }).pullRequestNumber, 7);
    for (const v of [0, -3, 1.5, 'x', '1e3', NaN, {}, [5], true]) {
      assert.strictEqual(cb.buildGluecronPayload({ ...base, pullRequestNumber: v }).pullRequestNumber, null, String(v));
    }
  });
  it('the body on the wire carries it', async () => {
    let body;
    const fetchImpl = async (_u, o) => { body = JSON.parse(o.body); return { ok: true, status: 200, headers: { get: () => null } }; };
    await cb.sendGluecronCallback({ ...base, pullRequestNumber: 9, env: ENV, fetchImpl });
    assert.strictEqual(body.pullRequestNumber, 9);
  });
  it('a resend carries the stored row number (control: a push row resends null)', async () => {
    for (const [n, want] of [[412, 412], [null, null]]) {
      const bodies = [];
      const fetchImpl = async (_u, o) => { bodies.push(JSON.parse(o.body)); return { ok: true, status: 200, headers: { get: () => null } }; };
      const row = { id: 1, repository: 'o/r', sha: SHA, status: 'done', result_json: RESULT, pull_request_number: n,
        metadata: { callback: { state: 'undelivered', status: 503 } } };
      const queueStore = { getScanByEventId: async () => row, recordCallbackDelivery: async () => {} };
      const out = await cb.resendUndeliveredVerdict({ eventId: 'e', repository: 'o/r', sha: SHA, sql: {}, queueStore, env: ENV, fetchImpl });
      assert.strictEqual(out.resent, true);
      assert.strictEqual(bodies[0].pullRequestNumber, want);
    }
  });
});

describe('the tick dispatcher hands the job\'s number to the Merjax callback', () => {
  it('the gluecron branch of dispatchCallback passes pullRequestNumber', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'api', 'scan', 'worker', 'tick', 'route.ts'), 'utf8');
    const at = src.indexOf('await sendGluecronCallback({');
    assert.ok(at > 0);
    assert.match(src.slice(at, at + 400), /pullRequestNumber: args\.pullRequestNumber \?\? null/);
  });
});

describe('whole-repo status is scoped', () => {
  const cut = {
    modules: [{ name: 'm', status: 'passed' }], totalIssues: 108, duration: 5, status: 'complete',
    engineMeta: { gateStatus: 'BLOCKED', budget: { seconds: 60, intended: 40, ran: 12, deferredCount: 28 } },
    findingSummary: { blocking: 108 },
  };
  it('keeps every old field and adds an explicit scope', () => {
    const p = cb.buildGluecronPayload({ ...base, scanResult: cut });
    assert.strictEqual(p.details.verdictScope, 'change');
    assert.strictEqual(p.details.wholeRepo.gateStatus, 'BLOCKED');
    assert.strictEqual(p.details.wholeRepo.blocking, 108);
    assert.strictEqual(p.details.engineMeta.gateStatus, 'BLOCKED', 'engineMeta is not removed');
    assert.deepStrictEqual(p.details.engineMeta.budget, cut.engineMeta.budget);
    assert.strictEqual(p.details.findingSummary.blocking, 108);
    assert.strictEqual(cut.verdictScope, undefined, 'the stored result is not mutated');
  });
  it('a cut scan with 108 pre-existing blockers says so in the summary, and is not a failure', () => {
    const findings = Array.from({ length: 108 }, (_, i) => ({ id: `m:r${i}`, module: 'nPlusOne', rule: `r${i}`, severity: 'error', confidence: 1, blocking: true, file: `old/o${i}.ts`, line: 1, message: 'x', inDiff: false }));
    const r = { modules: [{ name: 'nPlusOne', status: 'failed', issues: 108, checks: [], details: [] }], totalIssues: 108, duration: 5, status: 'complete', changedFiles: 3, findings,
      findingSummary: { blocking: 108, duplicatesCollapsed: 0, hiddenLowConfidence: 0 },
      engineMeta: { gateStatus: 'BLOCKED', budget: { seconds: 60, intended: 40, ran: 12, deferredCount: 28 }, deferred: [{ module: 'z', reason: 'budget' }] } };
    const p = cb.buildGluecronPayload({ ...base, scanResult: r, pullRequestNumber: 3 });
    assert.strictEqual(p.status, 'error');
    assert.match(p.summary, /108 blocking finding\(s\), all pre-existing — not enforced on this change/);
    assert.strictEqual(p.details.wholeRepo.blocking, 108);
    assert.strictEqual(p.details.verdictScope, 'change');
    assert.ok(!('blockingInChange' in p));
  });
  it('control: a scan with no engine figures says null, not a made-up pass', () => {
    const p = cb.buildGluecronPayload(base);
    assert.deepStrictEqual([p.details.wholeRepo.gateStatus, p.details.wholeRepo.blocking], [null, null]);
  });
  it('the contract fixture matches the payload keys', () => {
    const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'contracts', 'verdict-pr-number-and-scope.v1.json'), 'utf8'));
    const p = cb.buildGluecronPayload({ ...base, scanResult: cut, pullRequestNumber: 412 });
    assert.strictEqual(fx.example.pullRequestNumber, p.pullRequestNumber);
    assert.deepStrictEqual(fx.example.details, { verdictScope: p.details.verdictScope, wholeRepo: p.details.wholeRepo });
  });
});
