'use strict';

/**
 * ADR-015 A23 (GT-F.186): the scan page (findings, not checked, fix PRs, raw) and `scan.triage`.
 * Each rule has its control: the case that fires and the neighbour that must stay quiet.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadControl, makeFakeSql, makeReq, SAME, KEY, ROOT } = require('./control-harness');

const actions = loadControl('app/lib/control/actions.ts');
const registry = loadControl('app/lib/control/actions/registry.ts');
const contracts = loadControl('app/lib/control/contracts.ts');
const jobsRegistry = loadControl('app/lib/control/jobs/registry.ts');
const jobsStore = loadControl('app/lib/control/stores/jobs.ts');
const redact = loadControl('app/lib/control/read/scan-redact.ts');
const triage = loadControl('app/lib/control/scan-triage.ts');

const env = { CONTROL_AUDIT_KEY: KEY };
const T0 = new Date('2026-11-11T10:00:00Z');
const actor = (role) => ({ login: 'craig', role, sessionId: 's'.repeat(64), ip: '203.0.113.7', ua: 'UA-1' });
const grantOk = async () => ({ ok: true });
const grantNo = async () => ({ ok: false, reason: 'no grant for this action and input' });
const flat = (s) => s.reduce((t, x, i) => t + (i ? `$${i}` : '') + x, '').replace(/\s+/g, ' ').trim();

// Distinctive credential values: no five-character window of either appears in any fixed sentence of the page.
const AWS = 'AK' + 'IA' + 'ZQ7WX3JL' + 'MN2P4RTV';
const GHP = 'gh' + 'p_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
const WHSEC = 'wh' + 'sec_' + 'abcdefghijklmnop';
const PASS = 'tr0ub4dor&3xqzv';
const mod = (name, details, extra = {}) => ({ name, status: details.length ? 'failed' : 'passed', checks: 3, issues: details.length, duration: 12, details, ...extra });
const SCAN = {
  id: 'scan-1', repo_url: 'https://github.com/acme/widgets', tier: 'full', status: 'completed', score: 80, duration_ms: 900,
  created_at: '2026-11-11T09:00:00.000Z', started_at: '2026-11-11T09:00:01.000Z', completed_at: '2026-11-11T09:01:00.000Z', summary: '4 modules, 3 issues',
  modules_run: ['secrets', 'envVars', 'lint', 'clean'],
  results: [
    mod('secrets', [`config/app.js:12: AWS access key ${AWS} secret=${PASS}`]),
    mod('envVars', [`.env.example:3: API_KEY=${PASS}`]),
    mod('lint', ['src/a.js:4: missing return type', 'src/b.js:9: token ' + GHP + ' in a comment']),
    mod('clean', []),
  ],
};

/** The harness fake plus scans, fixes_log and control_jobs; every statement is recorded and every one is matched on its text. */
function world(seed = {}) {
  const fake = makeFakeSql();
  const x = { scans: [{ ...SCAN, ...seed.scan }], fixes: seed.fixes ?? [], jobs: seed.jobs ?? [], down: false, texts: [], fixesDown: false };
  const exec = (text, v) => {
    x.texts.push({ text, v });
    if (x.down) throw new Error('connection refused: password=hunter2');
    if (/^SELECT status, repo_url FROM scans WHERE id = \$1$/.test(text)) return x.scans.filter((s) => s.id === v[0]).map((s) => ({ status: s.status, repo_url: s.repo_url }));
    if (/^SELECT id, repo_url, tier, status, score, duration_ms, created_at, started_at, completed_at, summary, results, modules_run FROM scans WHERE id = \$1$/.test(text)) return x.scans.filter((s) => s.id === v[0]);
    if (/^SELECT status, tier, score, results FROM scans WHERE id = \$1$/.test(text)) return x.scans.filter((s) => s.id === v[0]);
    if (/FROM fixes_log/.test(text)) {
      if (x.fixesDown) throw new Error('relation "fixes_log" is locked by 10.0.0.7');
      const rows = x.fixes.filter((f) => f.repo_name === v[0] && f.created_at >= v[1]);
      return /COUNT/.test(text) ? [{ n: rows.length }] : rows;
    }
    if (/FROM control_jobs/.test(text)) return x.jobs.filter((j) => j.kind === v[0] && j.input.scanId === v[1]).sort((a, b) => b.id - a.id).slice(0, 1);
    if (/^INSERT INTO control_jobs/.test(text)) {
      if (x.jobs.some((j) => j.kind === v[0] && j.dedupe_key === v[1])) throw new Error('duplicate key value violates unique constraint (kind, dedupe_key)');
      x.jobs.push({ id: x.jobs.length + 1, kind: v[0], dedupe_key: v[1], actor: v[2], input: JSON.parse(v[3]), state: 'queued', created_at: T0.toISOString() });
      return [];
    }
    return null;
  };
  const sql = (strings, ...values) => {
    const text = flat(strings);
    if (!/FROM scans|fixes_log|control_jobs/.test(text)) return fake.sql(strings, ...values);
    const run = () => exec(text, values);
    return { text, values, exec: run, then: (res, rej) => { try { return Promise.resolve(run()).then(res, rej); } catch (e) { return Promise.reject(e).then(res, rej); } } };
  };
  sql.query = fake.sql.query;
  sql.transaction = async (list) => {
    const snap = JSON.stringify(x.jobs);
    try { return await fake.sql.transaction(list); } catch (e) { x.jobs = JSON.parse(snap); throw e; }
  };
  return { sql, fake, x };
}

const run = (w, name, role, inp, extra = {}) =>
  actions.executeAction(name, inp, actor(role), { sql: w.sql, now: T0, env, consumeStepUpGrant: grantOk, ...extra });
const FIVE = (secret) => Array.from({ length: secret.length - 4 }, (_, i) => secret.slice(i, i + 5));

describe('the registry row (ADR-015 6.4): scan.triage is implemented, operator, step-up, spends', () => {
  it('ruled role, effects and step-up are kept, and the registry judge is clean', () => {
    const a = registry.findAction('scan.triage');
    assert.notEqual(a.status, 'declared');
    assert.deepEqual([a.role, a.stepUp, [...a.effects], a.rowExpectation], ['operator', true, ['spends'], 'not-applicable']);
    assert.deepEqual(registry.registryProblems(registry.ACTIONS), []);
  });
  it('control: the same judge rejects a planted triage whose step-up disagrees with its effects', () => {
    assert.match(registry.registryProblems([{ ...registry.findAction('scan.triage'), stepUp: false }])[0], /stepUp is false/);
  });
});

describe('scan.triage: a job, never work in the request', () => {
  it('without a grant it is 403 step_up_required and nothing changes (control: with one it queues a job)', async () => {
    const w = world();
    const no = await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' }, { consumeStepUpGrant: grantNo });
    assert.deepEqual([no.ok, no.status, no.error], [false, 403, 'step_up_required']);
    assert.deepEqual([w.x.jobs.length, w.fake.db.audit.length], [0, 0]);
    const yes = await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' });
    assert.equal(yes.ok, true);
    assert.equal(w.x.jobs.length, 1);
    assert.equal(w.x.jobs[0].kind, 'scan_triage');
    assert.deepEqual(w.x.jobs[0].input, { scanId: 'scan-1' });
    assert.equal(w.fake.db.audit[0].action, 'scan.triage');
    assert.match(yes.blastRadius, /queues 1 triage job for scan scan-1 .*makes no AI call and no outside request/);
  });
  it('the grant is bound to this action and this exact input', async () => {
    const w = world();
    let seen;
    await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' }, { consumeStepUpGrant: async (...a) => ((seen = a), { ok: true }) });
    assert.deepEqual(seen, ['s'.repeat(64), 'scan.triage', contracts.sha256Hex(contracts.stableStringify({ scanId: 'scan-1' }))]);
  });
  it('each run is its own job: the key is a nonce, never the input (control: a key built from the input collides on the second run)', async () => {
    const w = world();
    const a = await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' });
    const b = await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' });
    assert.deepEqual([a.ok, b.ok], [true, true]);
    assert.equal(w.x.jobs.length, 2);
    for (const j of w.x.jobs) assert.match(j.dedupe_key, /^scan-triage:[0-9a-f-]{36}$/, 'nothing of the input in the key');
    assert.notEqual(w.x.jobs[0].dedupe_key, w.x.jobs[1].dedupe_key);
    const keyed = `scan-triage:${contracts.sha256Hex(contracts.stableStringify({ scanId: 'scan-1' }))}`;
    const plant = (k) => w.sql`INSERT INTO control_jobs (kind, dedupe_key, actor, input, max_attempts) VALUES (${'scan_triage'}, ${k}, ${'craig'}, ${'{}'}::jsonb, 1)`;
    plant(keyed).exec();
    assert.throws(() => plant(keyed).exec(), /duplicate key/);
  });
  it('a viewer is 403; a malformed id is 400; no scan is 404; an unfinished scan is 404 with the reason; the audit write failing leaves no job', async () => {
    const w = world({ scan: {} });
    assert.equal((await run(w, 'scan.triage', 'viewer', { scanId: 'scan-1' })).status, 403);
    for (const bad of [{}, { scanId: '' }, { scanId: 'a b' }, { scanId: 'x'.repeat(81) }, { scanId: 5 }, null]) assert.equal((await run(w, 'scan.triage', 'operator', bad)).status, 400, JSON.stringify(bad));
    assert.equal((await run(w, 'scan.triage', 'operator', { scanId: 'missing' })).status, 404);
    w.x.scans[0].status = 'running';
    const r = await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' });
    assert.deepEqual([r.status, /only a finished scan can be triaged; this one is running/.test(r.reason)], [404, true]);
    w.x.scans[0].status = 'completed';
    w.fake.flags.failAuditInsert = true;
    assert.equal((await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' })).ok, false);
    assert.equal(w.x.jobs.length, 0, 'no audit row, no job');
    w.fake.flags.failAuditInsert = false;
    assert.equal((await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' })).ok, true);
  });
  it('the action issues no AI or outside call: no fetch, no spend-guard, no key in the source', () => {
    for (const f of ['app/lib/control/actions/scans-triage.ts', 'app/lib/control/jobs/scans-triage.ts', 'app/lib/control/scan-triage.ts']) {
      const code = fs.readFileSync(path.join(ROOT, 'website', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      assert.doesNotMatch(code, /fetch\(|https?\.request|anthropic|ANTHROPIC|guarded-fetch/i, f);
    }
  });
});

describe('the scan_triage job', () => {
  it('is registered once; control: a kind nobody registered is refused by the same enqueue', async () => {
    assert.equal(jobsRegistry.isRegisteredKind('scan_triage'), true);
    assert.equal(jobsRegistry.isRegisteredKind('scan_triage_nope'), false);
    const w = world();
    const refused = await jobsStore.enqueueJob(w.sql, { kind: 'scan_triage_nope', dedupeKey: 'k1', actor: 'craig' });
    assert.match(refused.reason, /no handler registered/);
    assert.deepEqual(Object.keys(jobsRegistry.OWNERS.scans), ['scan_triage']);
  });
  it('summarises the one stored layer, marks the other two NOT CHECKED, makes no network call and redacts every line', async () => {
    const w = world();
    const realFetch = global.fetch;
    global.fetch = () => assert.fail('the triage job must not call the network');
    let out;
    try { out = await jobsRegistry.allHandlers().scan_triage({ id: 1, kind: 'scan_triage', attempt: 1, input: { scanId: 'scan-1' }, actor: 'craig' }, { sql: w.sql }); } finally { global.fetch = realFetch; }
    assert.deepEqual(out.layersChecked, ['source']);
    assert.deepEqual(out.layersNotChecked.map((l) => l.layer), ['server', 'browser']);
    assert.ok(out.totalIssues > 0);
    const text = JSON.stringify(out);
    for (const w5 of [...FIVE(AWS), ...FIVE(PASS), GHP.slice(0, 20)]) assert.ok(!text.includes(w5), `leaked ${w5}`);
    assert.ok(text.includes('missing return type'), 'control: an ordinary finding line is kept');
  });
  it('a scan that did not complete is "did not complete", never the correlator\'s three-layer blame (control: a complete scan gets the correlator)', async () => {
    const failed = world({ scan: { status: 'failed', score: null } });
    const out = await jobsRegistry.allHandlers().scan_triage({ id: 1, kind: 'scan_triage', attempt: 1, input: { scanId: 'scan-1' }, actor: 'craig' }, { sql: failed.sql });
    assert.match(out.verdict.headline, /did not complete in full/);
    assert.doesNotMatch(JSON.stringify(out.verdict), /all three/i);
    const good = triage.triageOf('scan-1', { status: 'completed', tier: 'full', withheld: null, results: [mod('clean', [])] }, T0);
    assert.doesNotMatch(good.verdict.headline, /did not complete/);
  });
  it('a missing scan, a bad input and a scan with no module list each fail the job with a plain sentence', async () => {
    const h = jobsRegistry.allHandlers().scan_triage;
    const w = world({ scan: { results: null } });
    await assert.rejects(h({ id: 1, kind: 'scan_triage', attempt: 1, input: { scanId: 'nope' }, actor: 'c' }, { sql: w.sql }), /no longer exists/);
    await assert.rejects(h({ id: 1, kind: 'scan_triage', attempt: 1, input: {}, actor: 'c' }, { sql: w.sql }), /names no scan/);
    await assert.rejects(h({ id: 1, kind: 'scan_triage', attempt: 1, input: { scanId: 'scan-1' }, actor: 'c' }, { sql: w.sql }), /no module list/);
  });
  it('a stored triage result is a boundary: secrets planted in it are withheld on read, and a non-result is unreadable', () => {
    const planted = { scanId: 's', layersChecked: ['source'], layersNotChecked: [], verdict: { layer: 'source', confidence: 'high', headline: `key ${AWS}`, rationale: '', recommendedNext: '' }, topFindings: [{ module: 'secrets', severity: 'error', detail: `a.js:1: ${PASS}` }], totalIssues: 1, failedModules: 0, generatedAt: 'x' };
    const text = JSON.stringify(triage.parseTriage(planted));
    for (const w5 of [...FIVE(AWS), ...FIVE(PASS)]) assert.ok(!text.includes(w5), w5);
    assert.equal(triage.parseTriage({ nope: 1 }), null);
    assert.equal(triage.parseTriage('x'), null);
  });
});

describe('a secret snippet shows no character of the value', () => {
  it('a vendor token in an ordinary module is redacted by the shared redactor (control: its neighbour line stays)', () => {
    const line = redact.safeLine('lint', 'src/b.js:9: token ' + GHP + ' in a comment');
    assert.doesNotMatch(line, /ghp_/);
    assert.equal(redact.safeLine('lint', 'src/a.js:4: missing return type'), 'src/a.js:4: missing return type');
  });
  it('a credential line with no location is withheld whole, and a non-string is empty text, never "undefined"', () => {
    assert.equal(redact.safeLine('secrets', `just ${PASS}`), redact.WITHHELD);
    assert.equal(redact.safeLine('lint', 42), '');
  });
});

describe('a credential-shaped line is withheld by its CONTENT, under any module name', () => {
  // [line, the values no five-character window of which may appear]
  const CASES = [
    ['src/a.js:12: DB_PASSWORD = "hunter2hunter2"', ['hunter2hunter2']],
    ['src/a.js:12: "password": "hunter2hunter2"', ['hunter2hunter2']],
    ['src/a.js:9: Found hardcoded password "Tr0ub4dor&3x"', ['Tr0ub4dor&3x']],
    ['src/a.js:9: pass=hunter22', ['hunter22']],
    ['src/a.js:9: client_secret: "abcd"', []],
    ['.env:3: STRIPE_WEBHOOK=' + WHSEC + '', ['' + WHSEC]],
    ['src/a.js:9: jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc', ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0']],
    ['src/k.pem:1: -----BEGIN RSA PRIVATE KEY-----', ['BEGIN RSA']],
    ['src/k.pem:2: MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7']],
    ['src/a.js:4: postgres://user:p%40ss@host/db', ['p%40ss']],
  ];
  const windows = (vals) => vals.flatMap((v) => (v.length < 5 ? [v] : FIVE(v)));
  const ORDINARY = ['src/a.js:4: const total = items.length', 'src/a.js:4: calls https://example.com/docs/index without userinfo', 'src/a.js:7: the token bucket limiter has no refill rate', 'src/a.js:4: missing return type'];
  const scanWith = (lines) => ({ scan: { results: [mod('security', lines), mod('terraform', lines)], modules_run: ['security', 'terraform'] } });

  it('each line on its own is withheld to location plus the fixed sentence', () => {
    for (const [line] of CASES) assert.match(redact.safeLine('security', line), /^[^\s:]+:\d+: a credential-shaped value was found here; its text is withheld$|^a credential-shaped/, line);
  });
  it('a planted credential inside a stored triage result is still withheld on read, for every case', () => {
    for (const [line, vals] of CASES) {
      const planted = { scanId: 's', layersChecked: ['source'], layersNotChecked: [], verdict: { layer: 'source', confidence: 'high', headline: 'h', rationale: line, recommendedNext: 'n' }, topFindings: [{ module: 'security', severity: 'error', detail: line }], totalIssues: 1, failedModules: 0, generatedAt: 'x' };
      const text = JSON.stringify(triage.parseTriage(planted));
      for (const v of windows(vals)) assert.ok(!text.includes(v), `${v} leaked`);
    }
  });
});

describe('addresses are shown without userinfo, query or fragment', () => {
  const TOKEN = 'zq9Xr4MtLp27';
  it('an address that does not parse is not shown, and a non-web scheme is not shown', () => {
    for (const bad of [`not a url ${TOKEN}`, `ssh://git:${TOKEN}@h/x`, '', null]) assert.equal(redact.safeUrl(bad), redact.NOT_SHOWN);
  });
});

// The second review's cases. One array; these rest on the shared redactor's keyed-value rules, which this page reads through changedByRedactor.
const HEX32 = '9f86d081884c7d659a2feaa0c55ad015';
const REDACTOR_EXPECTED = [
  ['password is hunter2x', 'hunter2x'], ['--password hunter2x', 'hunter2x'], ['-u admin:hunter2x', 'hunter2x'], ['pw: hunter2x', 'hunter2x'],
  ['Cookie: session=Zq9xTr4m; other=1', 'Zq9xTr4m'], ['sid=Zq9xTr4m', 'Zq9xTr4m'], ['sessionid=Zq9xTr4m', 'Zq9xTr4m'], ['csrf=Zq9xTr4m', 'Zq9xTr4m'],
  ['otp: 482913', '482913'], ['pin: 482913', '482913'], ['jwt: Zq9xTr4m', 'Zq9xTr4m'], ['pat=Zq9xTr4m', 'Zq9xTr4m'],
  [`hash ${HEX32}`, HEX32.slice(8, 14)], ['Bearer short', 'short'], ['postgres://u:Zq9/xTr4m@h/db', 'xTr4m'], ['xsk_live_abcdefgh12', 'abcdefgh12'],
];
describe('shared-redactor cases: every one is withheld by the page', () => {
  for (const [input, value] of REDACTOR_EXPECTED) {
    it(`withholds: ${input.slice(0, 40)}`, () => {
      const out = redact.safeLine('lint', `src/a.js:3: ${input}`);
      assert.ok(!out.includes(value), `shown ${value}: ${out}`);
    });
  }
});

// A23 review findings 1 and 2: the action never emits a raw repository address, and safeUrl never shows part of a password.
describe('scan.triage emits the repository address only through safeUrl (finding 1)', () => {
  const TOK = ['zq9Xr4', 'MtLp27'].join('');
  it('a repo_url with userinfo: the token is in no declared effect, blast radius, event, audit row or job; host and path still are', async () => {
    const w = world({ scan: { repo_url: `https://x-access:${TOK}@github.com/acme/widgets.git?token=${TOK}` } });
    const r = await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' });
    assert.equal(r.ok, true);
    const everything = JSON.stringify([r, w.fake.db.audit, w.fake.db.events ?? null, w.x.jobs, w.x.texts.filter((t) => /^INSERT/.test(t.text))]);
    for (const w5 of FIVE(TOK)) assert.ok(!everything.includes(w5), `leaked ${w5}`);
    assert.match(r.blastRadius, /\(https:\/\/github\.com\/acme\/widgets\.git, completed\)/);
    assert.equal(w.fake.db.audit[0].before_state.repo, 'https://github.com/acme/widgets.git');
  });
  it('a password holding "@" and "/" leaves no part of it and no guessed host (control: a clean address is verbatim)', async () => {
    const w = world({ scan: { repo_url: `https://user:p@${TOK}/word@github.com/a/b` } });
    const r = await run(w, 'scan.triage', 'operator', { scanId: 'scan-1' });
    assert.ok(!JSON.stringify([r, w.fake.db.audit]).includes(TOK));
    assert.match(r.blastRadius, /\(address not shown, completed\)/);
    const ok = await run(world(), 'scan.triage', 'operator', { scanId: 'scan-1' });
    assert.match(ok.blastRadius, /\(https:\/\/github\.com\/acme\/widgets, completed\)/);
  });
});

describe('safeUrl: an "@" that is not the parsed userinfo separator means the address is not shown (finding 2)', () => {
  const NS = () => redact.NOT_SHOWN;
  const cases = [
    ['https://user:p@ss/word@github.com/a/b', NS],
    ['https://user:p@ss@host/a', NS],
    ['https://u:p%40ss@host/a', () => 'https://host/a'],
    ['https://host/a@b/c', NS], // decision: an "@" in the path of a URL with no userinfo is not shown
    ['https://host/a/b', () => 'https://host/a/b'],
    ['https://:tok@host/a/b.git', () => 'https://host/a/b.git'],
    ['https://u:pw@host/a/b?x=1#f', () => 'https://host/a/b'],
    ['https://host/a/b?e=a@b', () => 'https://host/a/b'],
    ['https://host/a/b#me@x', () => 'https://host/a/b'],
    ['https://@host/a', NS],
    ['https://u:p\\@host/a', NS],
    ['git@host:o/r.git', NS],
    ['ssh://u:pw@h/x', NS],
    ['x-access:tok@host/a/b', NS],
    ['acme/widgets', () => 'acme/widgets'],
  ];
  for (const [input, want] of cases) {
    it(`${JSON.stringify(input)} -> ${JSON.stringify(want())}`, () => assert.equal(redact.safeUrl(input), want()));
  }
});

describe('the page keeps only the key words the shared redactor does not cover (control: its neighbours are shown)', () => {
  const V = ['Zq9xTr', '4mLp'].join('');
  for (const w of ['cred', 'dsn', 'salt']) {
    it(`${w}: value is withheld`, () => assert.ok(!redact.safeLine('lint', `src/a.js:3: ${w}: ${V}`).includes(V)));
  }
  it('an ordinary neighbour line is shown verbatim', () => assert.equal(redact.safeLine('lint', 'src/a.js:3: credits are listed in the footer'), 'src/a.js:3: credits are listed in the footer'));
});

// The page is STRICTER than the shared redactor: it withholds whole lines on suspicion (it can afford false positives),
// while the redactor must keep text readable. Each case below was shown by the redactor alone and must be withheld here.
describe('the page keeps its own strict layer on top of the shared redactor', () => {
  const XOX = 'xo' + 'xb-' + '1234-abcdef';
  const GH = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
  const DIGITS = '1'.repeat(8).repeat(5);
  const LETTERS = 'q'.repeat(41);
  const WITHHELD_LINES = [
    'a.js:13: url https://u:p/w@host/x',
    'a.js:17: config.password = process.env.X || "hunter2x"',
    'a.js:18: const passwords = ["a1b2c3"]; passwords[0]',
    'a.js:1: passwords[i] = "x1y2z3"',
    `a.js:20: id ${DIGITS}`,
    `a.js:21: id ${LETTERS}`,
    'a.js:22: eyJhbGciOiJIUzI1NiJ9.e30.abc',
    'a.js:23: -----BEGIN PRIVATE KEY-----',
  ];
  for (const l of WITHHELD_LINES) it(`withheld: ${l.slice(0, 50)}`, () => assert.match(redact.safeLine('lint', l), /credential-shaped value/));
  it('safeText: a bearer token is withheld (control: "bearer scheme documented" is shown)', () => {
    assert.equal(redact.safeText('a.js:19: bearer abc12345'), redact.WITHHELD);
    assert.equal(redact.safeText('a.js:16: bearer scheme documented'), 'a.js:16: bearer scheme documented');
    assert.match(redact.safeLine('lint', 'a.js:19: bearer abc12345'), /credential-shaped value/);
  });
  it('safeUrl fallback: a vendor-prefixed text with a slash is not shown as an address', () => {
    assert.equal(redact.safeUrl(`${XOX}/x`), redact.NOT_SHOWN);
    assert.equal(redact.safeUrl(`${GH}/repo`), redact.NOT_SHOWN);
  });
  const QUIET = [
    'a.js:3: const items = Object.keys(map)', 'a.js:4: <li key={item.id}>', 'a.js:5: authentication middleware is missing',
    'a.js:6: credits are listed in the footer', 'a.js:7: Function is 72 lines long; limit is 50', 'a.js:8: private method _foo is never used',
  ];
  for (const l of QUIET) it(`still shown: ${l.slice(0, 50)}`, () => assert.equal(redact.safeLine('lint', l), l));
  it('a 40-hex commit id line is withheld, as it was before this layer was restored (mixed letters and digits)', () => {
    assert.match(redact.safeLine('lint', 'a.js:13: commit 0123456789abcdef0123456789abcdef01234567 touched'), /credential-shaped value/);
  });
});

// Review of eba38d60: a key word that is a SEGMENT of a name, an index or closing quote before the assignment, and a call with a literal
// were shown with the value visible. The identifier that contains a key word is what counts, the way the older rule read it.
describe('the strict layer reads an identifier that contains a key word (segment, index, quoted key, call form)', () => {
  const V = ['Zq9xTr', '4m'].join('');
  const WITHHELD_FORMS = [
    `DB_PASSWORD = process.env.DB_PASSWORD || '${V}'`, `client_secret = process.env.client_secret || '${V}'`, `SessionKey = process.env.SessionKey || '${V}'`,
    `API_KEY('${V}')`, `refresh_token('${V}')`,
    `password[0] = ${V}`, `secret[0] = ${V}`, `AUTH_TOKEN[0] = ${V}`,
    `"cred": "${V}"`, `'dsn': '${V}'`, `"salt": "${V}"`, `my_salt_value = ${V}`,
    `accesstoken: ${V}`, `sessionkey: ${V}`, `SESSIONKEY=${V}`,
  ];
  for (const f of WITHHELD_FORMS) {
    it(`withheld, value not shown: ${f.slice(0, 48)}`, () => {
      const out = redact.safeLine('lint', `src/a.js:12: ${f}`);
      assert.match(out, /credential-shaped value/);
      assert.ok(!out.includes(V));
    });
  }
  const QUIET = [
    'a.js:3: const items = Object.keys(map)', // a call whose argument is an identifier, not a literal
    'a.js:4: <li key={item.id}>', // the bare word key followed by ={
    'a.js:5: authentication middleware is missing', 'a.js:6: credits are listed in the footer',
    'a.js:7: throw new Error("password must be at least 8 characters")', 'a.js:8: t("auth.error.invalid")',
  ];
  for (const l of QUIET) it(`still shown: ${l.slice(0, 56)}`, () => assert.equal(redact.safeLine('lint', l), l));
});

// Control pair for the call-form rule (KEYED_CALL): these are caught by it and by no other rule (removing it makes each fail).
describe('the call-form rule: a key-word call with a digit-bearing bare token or a short quoted literal is withheld', () => {
  const CALLS = ['a.js:7: api_key(abc123def)', 'a.js:8: setToken(zq9xtr4m)', "a.js:9: password('a1')"];
  for (const l of CALLS) {
    it(`withheld, argument not shown: ${l}`, () => {
      const out = redact.safeLine('lint', l);
      assert.match(out, /credential-shaped value/);
      assert.ok(!/abc123def|zq9xtr4m|a1/.test(out.replace(/^a\.js:\d+/, '')));
    });
  }
  it('neighbours with an identifier argument are shown', () => {
    assert.equal(redact.safeLine('lint', 'a.js:10: Object.keys(map)'), 'a.js:10: Object.keys(map)');
    assert.equal(redact.safeLine('lint', 'a.js:11: getToken(user)'), 'a.js:11: getToken(user)');
  });
});
