'use strict';
// A NUL, ESC, BEL or lone surrogate on a flagged line must never reach a stored
// or sent finding: jsonb refuses \u0000 (22P05) and the queue row was re-run
// until dead. Control pair: the dirty text is cleaned; normal text is unchanged.
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { cleanFindingText, jsonbSafeStringify, isDataError } = require('../src/core/finding-text');
const { normalizeFindings } = require('../src/core/finding-registry');
const { runWorkerTick } = require('../website/app/lib/scan-worker');
const { postGluecronPayload } = require('../website/app/lib/gluecron-callback');
const ledger = require('./helpers/schema-ledger');

const DIRTY = 'key = "a\u0000b\u001b[31m\u0007c\ud800d\udc00e"\tok\n';
const LONE = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;
const assertStorable = (json) => {
  assert.ok(!/\\u0000/.test(json), 'no \\u0000 escape');
  assert.ok(!LONE.test(json), 'no lone-surrogate escape');
};

describe('cleanFindingText', () => {
  test('NUL becomes the visible replacement, other controls are dropped, surrogates repaired', () => {
    assert.equal(cleanFindingText(DIRTY), 'key = "a\uFFFDb[31mc\uFFFDd\uFFFDe"\tok\n');
  });
  test('control: normal text (tab, LF, CR, unicode, an astral pair) is the same string', () => {
    const s = 'plain \t text\r\nwith é, 日本, 😀 and \\u0000 as literal text';
    assert.equal(cleanFindingText(s), s);
    assert.equal(cleanFindingText(null), null);
    assert.equal(cleanFindingText(undefined), undefined);
  });
});

describe('findings built from a check with dirty text', () => {
  const results = [{ module: 'security', checks: [{
    name: `security:eval:${'src/a\u0000.js'}`, passed: false, severity: 'error', file: 'src/a\u0000.js', line: 3,
    message: `eval in ${DIRTY}`, suggestion: `fix ${DIRTY}`, evidence: DIRTY,
  }] }];
  test('the finding exists and no field carries a control char or lone surrogate', () => {
    const f = normalizeFindings(results);
    assert.equal(f.length, 1);
    const json = JSON.stringify(f);
    assertStorable(json);
    assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(f[0].message + f[0].suggestion + f[0].evidence + f[0].file + f[0].id));
    assert.ok(f[0].message.includes('\uFFFD'));
    assert.ok(f[0].evidence.includes('ok'));
  });
  test('control: the raw serialization is NOT storable (the probe can fail)', () => {
    assert.ok(/\\u0000/.test(JSON.stringify(results)));
  });
  test('control: a normal finding keeps its id, rule, message and ignore line exactly', () => {
    const f = normalizeFindings([{ module: 'security', checks: [{
      name: 'security:eval:src/a.js:3', passed: false, severity: 'error', file: 'src/a.js', line: 3, message: 'eval() on user input', evidence: 'eval(x)',
    }] }])[0];
    assert.equal(f.id, 'security:security:eval:src/a.js:3');
    assert.equal(f.message, 'eval() on user input');
    assert.equal(f.evidence, 'eval(x)');
    assert.equal(f.file, 'src/a.js');
  });
});

describe('jsonbSafeStringify', () => {
  test('values and keys are made storable; clean input is identical to JSON.stringify', () => {
    assertStorable(jsonbSafeStringify({ [`k\u0000`]: DIRTY, arr: [DIRTY, 1, null], n: { x: '\udc00' } }));
    const clean = { a: 'b', c: [1, { d: 'e\n' }], n: null, t: true };
    assert.equal(jsonbSafeStringify(clean), JSON.stringify(clean));
    assert.equal(jsonbSafeStringify(undefined), undefined);
  });
});

describe('isDataError', () => {
  test('class 22 and the jsonb message are data errors; a connection error is not', () => {
    assert.equal(isDataError({ code: '22P05' }), true);
    assert.equal(isDataError(new Error('unsupported Unicode escape sequence\nDETAIL: \\u0000 cannot be converted to text.')), true);
    assert.equal(isDataError({ code: 'ECONNRESET', message: 'socket hang up' }), false);
    assert.equal(isDataError(new Error('connection terminated unexpectedly')), false);
    assert.equal(isDataError(null), false);
  });
});

describe('the worker ends a row once on a data error and keeps retrying a connection error', () => {
  beforeEach(() => ledger.at(9));
  afterEach(() => ledger.reset());
  const result = { status: 'complete', totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 5, modules: [{ name: 'lint', status: 'passed', checks: 1, issues: 0, duration: 1 }] };
  function queue(doneError) {
    const calls = { notChecked: [], failed: [] };
    return { calls, q: {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => ({ id: 7, event_id: 'e', repository: 'alice/webapp', sha: 'a'.repeat(40), ref: 'refs/heads/main', pull_request_number: null, attempts: 1 }),
      markDone: async () => { throw doneError; },
      markFailed: async (...a) => { calls.failed.push(a); return { updated: true, stale: false }; },
      markNotChecked: async (id, reason) => { calls.notChecked.push({ id, reason }); return { updated: true, stale: false }; },
    } };
  }
  const go = async (err) => {
    const { calls, q } = queue(err);
    const orig = console.error; console.error = () => {};
    try { await runWorkerTick({ sql: async () => [], queueStore: q, runScan: async () => result, sendCallback: async () => {} }); } finally { console.error = orig; }
    return calls;
  };
  test('data error: one markNotChecked with an authored reason, no raw error text', async () => {
    const calls = await go(Object.assign(new Error('unsupported Unicode escape sequence \\u0000 cannot be converted to text'), { code: '22P05' }));
    assert.equal(calls.notChecked.length, 1);
    assert.match(calls.notChecked[0].reason, /^result-not-storable: /);
    assert.ok(!/u0000|Unicode escape/i.test(calls.notChecked[0].reason));
  });
  test('control: a connection error leaves the row running to be reclaimed (no terminal write)', async () => {
    const calls = await go(Object.assign(new Error('connection terminated unexpectedly'), { code: 'ECONNRESET' }));
    assert.equal(calls.notChecked.length, 0);
    assert.equal(calls.failed.length, 0);
  });
});

describe('the callback body', () => {
  test('built from a result with dirty text it carries no \\u0000 or lone surrogate', async () => {
    let sent = null;
    const out = await postGluecronPayload({ repository: 'a/b', details: { findings: [{ message: DIRTY }] } }, {
      target: { url: 'https://merjax.com/hook', bearer: 'x' },
      fetchImpl: async (_u, init) => { sent = init.body; return { ok: true, status: 200, text: async () => '' }; },
    });
    assert.ok(out.sent !== false, JSON.stringify(out));
    assert.ok(sent, 'body was sent');
    assertStorable(sent);
    assert.ok(sent.includes('\uFFFD'));
  });
});
