// Host verdict callback and push-route refusals are visible in the journal (2026-11-19).
// Before: a delivered callback logged nothing (delivery inferred from silence) and a 401 at
// /api/events/push logged nothing. Control pair: success logs one `delivered` line, failure a
// status line, a bad credential one `refused` line, a valid push none; no secret ever appears.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', 'website');
const cb = require(path.join(WEB, 'app', 'lib', 'gluecron-callback.js'));
const eventsPush = require(path.join(WEB, 'app', 'lib', 'events-push.js'));

const SECRET = 'sekrit-bearer-0123456789';
const URL_ = 'https://host.example.test/api/hooks/gatetest';
const ENV = { GLUECRON_CALLBACK_URL: URL_, GLUECRON_CALLBACK_SECRET: SECRET };
const SHA = 'abcdef0123456789'.repeat(2) + 'abcdef01';
const EVENT_ID = '12345678-1234-4234-8234-123456789abc';
const RESULT = { modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, duration: 5, status: 'complete' };

/** Capture console.log/warn/error while fn runs. */
async function capture(fn) {
  const lines = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(saved)) console[k] = (...a) => lines.push(a.join(' '));
  try { return { out: await fn(), lines }; } finally { Object.assign(console, saved); }
}
const fetchWith = (status) => async () => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null } });
const send = (status) => cb.sendGluecronCallback({
  repository: 'owner/name', sha: SHA, scanResult: RESULT, eventId: EVENT_ID, env: ENV,
  fetchImpl: fetchWith(status), sleepImpl: async () => {},
});

describe('gluecron callback visibility', () => {
  it('a 2xx callback logs exactly one delivered line, with no URL or secret', async () => {
    const { out, lines } = await capture(() => send(200));
    assert.equal(out.sent, true);
    const delivered = lines.filter((l) => l.includes('delivered'));
    assert.equal(delivered.length, 1);
    assert.equal(lines.length, 1);
    assert.match(delivered[0], /^\[gluecron-callback\] delivered event=12345678 repo=owner\/name sha=abcdef012 status=200 ms=\d+$/);
    for (const l of lines) { assert.ok(!l.includes(SECRET)); assert.ok(!l.includes('host.example.test')); }
  });
  it('a 403 callback logs a failure line with status=403 and no delivered line', async () => {
    const { out, lines } = await capture(() => send(403));
    assert.equal(out.sent, false);
    assert.ok(!lines.some((l) => l.includes('delivered')));
    const fail = lines.filter((l) => l.includes('status=403'));
    assert.equal(fail.length, 1);
    assert.match(fail[0], /event=12345678 repo=owner\/name sha=abcdef012 status=403/);
    for (const l of lines) { assert.ok(!l.includes(SECRET)); assert.ok(!l.includes('host.example.test')); }
  });
});

/** Transpile the push route with the site's compiler; mocks stand in for its imports. */
function loadRoute() {
  const file = path.join(WEB, 'app', 'api', 'events', 'push', 'route.ts');
  const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  const processPushEvent = (a) => eventsPush.processPushEvent({ ...a, queueStore: { getQueueDepth: async () => 0, enqueueScan: async () => ({ duplicate: true }) } });
  const mocks = {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: init.status, headers: new Map() }) } },
    '@/app/lib/site-url': { siteUrl: () => 'https://gatetest.test' },
    '@/app/lib/db': { getDb: () => () => [] },
    '@/app/lib/events-push': { processPushEvent },
    '@/app/lib/scan-queue-store': {},
  };
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const real = m.require.bind(m);
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : real(id));
  m._compile(outputText, file);
  return m.exports;
}
const reqOf = (headers, body) => ({ text: async () => body, headers: { get: (k) => headers[k.toLowerCase()] ?? null } });

describe('push route refusal visibility', () => {
  const body = JSON.stringify({ eventId: EVENT_ID, repository: 'owner/name', sha: SHA, ref: 'refs/heads/main' });
  const BAD = 'Bearer wrong-token-9999';
  it('a bad credential logs one refused line, never the Authorization value', async () => {
    process.env.MERJAX_EMITTER_SECRET = 'emitter-secret-abc';
    const { POST } = loadRoute();
    const { out, lines } = await capture(() => POST(reqOf({ authorization: BAD }, body)));
    assert.equal(out.status, 401);
    const refused = lines.filter((l) => l.includes('[events-push] refused'));
    assert.equal(refused.length, 1);
    assert.equal(refused[0], '[events-push] refused status=401 reason=auth eventId=12345678 repo=owner/name');
    for (const l of lines) { assert.ok(!l.includes('wrong-token')); assert.ok(!l.includes('emitter-secret')); }
  });
  it('an unparseable body still logs one refused line with dashes', async () => {
    process.env.MERJAX_EMITTER_SECRET = 'emitter-secret-abc';
    const { POST } = loadRoute();
    const { lines } = await capture(() => POST(reqOf({ authorization: BAD }, 'not json')));
    assert.deepEqual(lines, ['[events-push] refused status=401 reason=auth eventId=- repo=-']);
  });
  it('control characters and ANSI escapes in an unauthenticated body never reach the log', async () => {
    process.env.MERJAX_EMITTER_SECRET = 'emitter-secret-abc';
    const { POST } = loadRoute();
    const hostile = JSON.stringify({ eventId: '\u001b[31m1234\n5678', repository: 'own\u001b]0;x\u0007er/na\r\nme', sha: SHA, ref: 'refs/heads/main' });
    const { lines } = await capture(() => POST(reqOf({ authorization: BAD }, hostile)));
    assert.equal(lines.length, 1);
    assert.ok(!/[^\x20-\x7e]/.test(lines[0]), `non-printable byte in: ${JSON.stringify(lines[0])}`);
    assert.equal(lines[0], '[events-push] refused status=401 reason=auth eventId=[31m1234 repo=own]0;xer/name');
  });
  it('a valid push logs no refused line', async () => {
    process.env.MERJAX_EMITTER_SECRET = 'emitter-secret-abc';
    const { POST } = loadRoute();
    const { out, lines } = await capture(() => POST(reqOf({ authorization: 'Bearer emitter-secret-abc' }, body)));
    assert.ok(out.status < 400, `status ${out.status}`);
    assert.ok(!lines.some((l) => l.includes('refused')));
  });
});
