'use strict';
/**
 * Admin PR #6 — "Health and deploy truth" (docs/admin-audit/05-synthesis.md
 * §4 rows tagged 6, §6 row 6 and proof 6). The pure half of the proof; the
 * browser half is website/e2e/admin-health.spec.ts.
 *
 * Defects this pins (01-measure "Health", "Shell"):
 *   1. Stale was age: any build older than 24 h behind main was stale, and a
 *      build one hour behind main was NOT — the opposite of the question the
 *      owner asks ("is what runs what we merged?"). Stale now means
 *      deployed ≠ main, never age; deployed = main is never stale, and a
 *      build AHEAD of main (a branch or unmerged deploy) is stale too — it
 *      read "● ahead · Stale: No" until review of #6498.
 *   2. The self-test's check ids were a hand list in the page AND the route
 *      (the git-host row was keyed "github" while the route answered
 *      "gluecron"); one roster in health-composite.js now keys both.
 *   3. "Ready" had two definitions: /api/status counted the catalogue's
 *      REQUIRED variables, /admin/health counted "no check failed" over its
 *      own env list (where the AI key was optional). env-catalogue.js
 *      `ready()` is the one definition both routes call.
 *   4. Before any run the page drew the primary action and a pending list;
 *      the rows now read "Not run yet" (◌) and nothing is a pass.
 *   5. The fix advice said to "visit /api/db/init", a POST-only route.
 *   6. No AI vendor or model name in owner-visible copy.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { FORBIDDEN, GLOBAL_ALLOW } = require('./helpers/vendor-names');

const WEB = path.join(__dirname, '..', 'website');
const TS_COMPILER_PATH = path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

/** Transpile a website .ts file with the site's own compiler and run it; `mocks` stand in for imports. */
function loadTs(rel, mocks = {}) {
  const file = path.join(WEB, rel);
  const ts = require(TS_COMPILER_PATH);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, resolveJsonModule: true },
    fileName: file,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : realRequire(id));
  m._compile(outputText, file);
  return m.exports;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** getBuildStatus() against a faked compare answer and a build of a given age. */
async function buildStatus(compare, ageMs) {
  const realFetch = global.fetch;
  global.fetch = async () => compare;
  try {
    const { getBuildStatus } = loadTs('app/lib/admin-build-status.ts', {
      // The build stamp is one definition (app/lib/engine-build.js, onboarding
      // PR 13): admin-build-status.ts reads buildStamp(), never build-info.json.
      '@/app/lib/engine-build': {
        buildStamp: () => ({ version: '1.0.0', commit: 'a'.repeat(40), builtAt: new Date(Date.now() - ageMs).toISOString() }),
      },
      '@/app/lib/git-host-config': { merjaxEnv: () => 'tok', gitHostBaseUrl: () => 'https://merjax.test' },
    });
    return await getBuildStatus();
  } finally {
    global.fetch = realFetch;
  }
}
// Merjax's commits listing for main: newest first. The deployed build is 'a' x40.
const DEPLOYED = 'a'.repeat(40);
const listing = (shas) => ({ ok: true, status: 200, json: async () => shas.map((sha) => ({ sha })) });
const compareSays = (status, behindBy) => {
  if (status === 'identical') return listing([DEPLOYED]);
  if (status === 'behind') return listing([...Array.from({ length: behindBy }, (_, i) => String(i % 10).repeat(40)), DEPLOYED]);
  return listing(['c'.repeat(40), 'd'.repeat(40)]); // deployed is not in main's page
};
const refused = { ok: false, status: 401, json: async () => ({}) };

describe('proof 6: stale means deployed ≠ main, never age', () => {
  it('deployed = main is never stale, however old the build', async () => {
    for (const age of [HOUR, 3 * DAY, 90 * DAY]) {
      const s = await buildStatus(compareSays('identical', 0), age);
      assert.equal(s.buildStale, false, `identical build ${age / HOUR} h old`);
    }
  });

  it('a build ONE HOUR old and one commit behind main is stale (the 24 h ceiling hid it)', async () => {
    const s = await buildStatus(compareSays('behind', 1), HOUR);
    assert.equal(s.buildStale, true);
  });

  it('a diverged build is stale — main has commits it lacks', async () => {
    const s = await buildStatus(compareSays('diverged'), HOUR);
    assert.equal(s.buildStale, true);
  });

  it('a build main does not contain (ahead or on a branch) is stale and never wears the pass mark', async () => {
    const s = await buildStatus(compareSays('diverged'), HOUR);
    assert.equal(s.buildStale, true, 'a branch or unmerged deploy read "not stale"');
    assert.notEqual(s.relation.mark, 'pass');
  });

  it('a deploy that could not be compared is cannot-tell (null), young or old — never "fresh"', async () => {
    for (const age of [HOUR, 3 * DAY]) {
      const s = await buildStatus(refused, age);
      assert.equal(s.buildStale, null, `uncompared build ${age / HOUR} h old`);
    }
  });

  it('the readiness line reads "= main · 0 behind" with the pass mark when deployed = main', async () => {
    const s = await buildStatus(compareSays('identical', 0), 3 * DAY);
    assert.deepEqual(s.relation, { mark: 'pass', text: '= main · 0 behind' });
  });

  it('behind main reads "≠ main · N behind" with a high mark; ahead, diverged and unknown say so', async () => {
    assert.deepEqual((await buildStatus(compareSays('behind', 4), HOUR)).relation, { mark: 'high', text: '≠ main · 4 behind' });
    assert.deepEqual((await buildStatus(compareSays('diverged'), HOUR)).relation, { mark: 'high', text: '≠ main · diverged, ? behind' });
    // 'ahead' cannot be read from a commits listing (it reads as diverged), but the line a main-ahead answer would print stays pinned.
    const { deployRelation } = loadTs('app/lib/admin-build-status.ts', {
      '@/app/lib/engine-build': { buildStamp: () => ({ commit: DEPLOYED, builtAt: null }) },
      '@/app/lib/git-host-config': { merjaxEnv: () => 'tok', gitHostBaseUrl: () => 'https://merjax.test' },
    });
    assert.deepEqual(deployRelation({ status: 'ahead', behindBy: 0, aheadBy: 3, commit: null, checked: true }), { mark: 'high', text: '≠ main · 3 ahead' });
    const unknown = (await buildStatus(refused, HOUR)).relation;
    assert.equal(unknown.mark, 'notrun');
    assert.match(unknown.text, /^cannot tell — /);
  });

  it('no 24-hour ceiling is left in the stale rule', () => {
    const src = read('app/lib/admin-build-status.ts');
    assert.ok(!/24 \* 60 \* 60/.test(src), 'a 24 h constant still sits in the stale rule');
  });
});

describe('one "Ready": env-catalogue ready() is the definition both routes call', () => {
  const catalogue = require(path.join(WEB, 'app/lib/env-catalogue.js'));
  // Values shaped like real ones, so the placeholder inspector accepts them.
  const REAL = {
    ANTHROPIC_API_KEY: 'sk-ant-api03-' + 'x7Kq'.repeat(20), // gluecron:allow-secret — fake fixture value, shaped so the placeholder inspector accepts it
    DATABASE_URL: 'postgres://gt:pw9Xq2@db.internal:5432/gatetest', // gluecron:allow-secret — fake fixture value, shaped so the placeholder inspector accepts it
    SESSION_SECRET: 'q8Zr2vLm4Tn6Yp1Wc3Xb5Kd7Hf9Js0Ga', // gluecron:allow-secret — fake fixture value, shaped so the placeholder inspector accepts it
    STRIPE_SECRET_KEY: 'sk_test_' + '51HxQ2kLmN3pR4sT5uV6wX7yZ8aB9cD0eF', // gluecron:allow-secret — fake fixture value, shaped so the placeholder inspector accepts it
    NEXT_PUBLIC_BASE_URL: 'https://gatetest.example',
  };

  it('every REQUIRED variable genuinely set → ready, nothing missing', () => {
    assert.equal(typeof catalogue.ready, 'function', 'env-catalogue has no ready()');
    const r = catalogue.ready(REAL);
    assert.equal(r.ready, true, JSON.stringify(r.missing));
    assert.deepEqual(r.missing, []);
  });

  it('the AI key is REQUIRED for Ready on both surfaces (health used to call it optional)', () => {
    const { ANTHROPIC_API_KEY: _drop, ...env } = REAL;
    const r = catalogue.ready(env);
    assert.equal(r.ready, false);
    assert.deepEqual(r.missing.map((m) => m.name), ['ANTHROPIC_API_KEY']);
    assert.ok(r.missing[0].why.length > 0, 'each missing name carries its why');
  });

  it('a placeholder is not set (control: the same name with a real value is)', () => {
    assert.equal(catalogue.ready({ ...REAL, DATABASE_URL: 'changeme' }).ready, false);
    assert.equal(catalogue.ready(REAL).ready, true);
  });

  it('/api/status and /api/admin/health both take Ready from catalogue.ready(), and health has no private env list', () => {
    const status = read('app/api/status/route.ts');
    const health = read('app/api/admin/health/route.ts');
    assert.match(status, /catalogue\.ready\(/, '/api/status computes Ready itself');
    assert.match(health, /catalogue\.ready\(/, '/api/admin/health computes Ready itself');
    assert.ok(!/const (required|optional) = \[/.test(health), 'health route still carries its own env list');
    assert.ok(!/fail === 0/.test(health), 'health still defines ready as "no check failed"');
  });
});

describe('one roster of self-test checks, keyed by catalogue id', () => {
  const composite = require(path.join(WEB, 'app/lib/health-composite.js'));
  const roster = composite.SELF_TEST_CHECKS;

  it('health-composite exports the roster: unique ids, a label each, frozen', () => {
    assert.ok(Array.isArray(roster) && roster.length >= 8, 'no SELF_TEST_CHECKS roster');
    const ids = roster.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length, 'duplicate id');
    for (const c of roster) assert.ok(typeof c.label === 'string' && c.label.length > 0, `${c.id} has no label`);
    assert.ok(Object.isFrozen(roster) && roster.every(Object.isFrozen));
  });

  it('ids shared with the deep-health checks mean the same subsystem (db, ai)', () => {
    for (const id of ['db', 'ai']) {
      assert.ok(composite.CHECK_NAMES.includes(id));
      assert.ok(roster.some((c) => c.id === id), `roster lacks ${id}`);
    }
  });

  it('the route answers exactly the roster — every check is built through check("<roster id>")', () => {
    const src = read('app/api/admin/health/route.ts');
    const built = new Set([...src.matchAll(/\bcheck\("([a-z-]+)"/g)].map((m) => m[1]));
    const ids = roster.map((c) => c.id);
    for (const id of built) assert.ok(ids.includes(id), `route builds "${id}", which the roster lacks`);
    for (const id of ids) assert.ok(built.has(id), `roster names "${id}", which the route never builds`);
    assert.ok(!/\blabel: "/.test(src), 'route types a label instead of taking it from the roster');
  });

  it('the page keys its rows on the same roster, with no list of its own', () => {
    const page = read('app/admin/health/page.tsx') + read('app/admin/health/self-test.ts');
    assert.match(page, /SELF_TEST_CHECKS/);
    assert.ok(!/const EXPECTED/.test(page), 'the page still has its own EXPECTED list');
  });
});

describe('the page: neutral before a run, ■ on a failing check, honest about gaps', () => {
  const marks = loadTs('app/admin/_ui/marks.ts');
  const view = loadTs('app/admin/health/self-test.ts', { '../_ui/marks': marks });
  const roster = require(path.join(WEB, 'app/lib/health-composite.js')).SELF_TEST_CHECKS;

  const report = (statusOf = {}) => ({
    ready: true,
    missingRequired: [],
    checks: roster.map((c) => ({ id: c.id, label: c.label, status: statusOf[c.id] || 'ok', detail: `${c.id} detail`, duration: 12 })),
    duration: 900,
    fingerprint: 'abc123def456',
    generated_at: '2026-10-15T09:00:00.000Z',
  });

  it('before a run every row reads "Not run yet" with the dashed mark, and nothing is a pass', () => {
    const rows = view.rowsOf(null);
    assert.deepEqual(rows.map((r) => r.id), roster.map((c) => c.id));
    for (const r of rows) {
      assert.equal(r.mark, 'notrun', r.id);
      assert.equal(r.word, 'Not run yet', r.id);
    }
    const h = view.headlineOf(null);
    assert.equal(h.mark, 'notrun');
    assert.match(h.text, /^Not run yet/);
  });

  it('a failing git-host check is a ■ blocker row that says "Failing"', () => {
    const rows = view.rowsOf(report({ 'git-host': 'fail' }));
    const git = rows.find((r) => r.id === 'git-host');
    assert.equal(git.mark, 'blocker');
    assert.equal(git.word, 'Failing');
    assert.equal(view.headlineOf(report({ 'git-host': 'fail' })).mark, 'blocker');
  });

  it('control: every check ok → every row ● and the headline is the one pass', () => {
    const rows = view.rowsOf(report());
    assert.ok(rows.every((r) => r.mark === 'pass' && r.word === 'Passed'));
    const h = view.headlineOf(report());
    assert.equal(h.mark, 'pass');
    assert.equal(h.text, `All ${roster.length} checks passed`);
  });

  it('a warning is ◆ and keeps the headline off pass', () => {
    const r = report({ payments: 'warn' });
    assert.equal(view.rowsOf(r).find((x) => x.id === 'payments').mark, 'high');
    assert.equal(view.headlineOf(r).mark, 'high');
  });

  it('a finished report missing a check reads "Not checked" (◌), and the headline is never a pass', () => {
    const r = report();
    r.checks = r.checks.filter((c) => c.id !== 'scan');
    const scan = view.rowsOf(r).find((x) => x.id === 'scan');
    assert.equal(scan.mark, 'notrun');
    assert.equal(scan.word, 'Not checked');
    assert.match(scan.detail, /no result for check id "scan"/);
    const h = view.headlineOf(r);
    assert.notEqual(h.mark, 'pass');
    assert.match(h.text, /1 not checked/);
  });

  it('a check the roster does not know is shown, never dropped', () => {
    const r = report();
    r.checks.push({ id: 'surprise', label: 'Surprise', status: 'fail', detail: 'x' });
    assert.ok(view.rowsOf(r).some((x) => x.id === 'surprise' && x.mark === 'blocker'));
  });

  it('the database fix says POST /api/db/init — never "visit" a POST-only route', () => {
    const text = JSON.stringify(view.FIXES);
    assert.match(view.FIXES.db.warn, /POST \/api\/db\/init/);
    assert.ok(!/visit \/api\/db\/init/i.test(text));
  });

  it('the copied report says what was not checked and carries no glyph-only status', () => {
    const r = report({ 'git-host': 'fail' });
    r.checks = r.checks.filter((c) => c.id !== 'scan');
    const md = view.reportMarkdown(r);
    assert.match(md, /■ Failing — Git host/);
    assert.match(md, /◌ Not checked — In-memory scan/);
  });
});

describe('copy: no AI vendor or model name an owner can read', () => {
  const scrub = (s) => GLOBAL_ALLOW.reduce((acc, allowed) => acc.split(allowed).join(' '), s);
  /** String and template literals only — identifiers and comments are not copy. */
  const literals = (src) => [...src.matchAll(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)].map((m) => m[0]);

  it('the roster labels, the fixes and the row words', () => {
    const composite = require(path.join(WEB, 'app/lib/health-composite.js'));
    const marks = loadTs('app/admin/_ui/marks.ts');
    const view = loadTs('app/admin/health/self-test.ts', { '../_ui/marks': marks });
    const copy = scrub(JSON.stringify([composite.SELF_TEST_CHECKS, view.FIXES]));
    assert.ok(!FORBIDDEN.test(copy), `vendor name in health copy: ${copy.match(FORBIDDEN)}`);
  });

  for (const rel of ['app/api/admin/health/route.ts', 'app/admin/health/page.tsx', 'app/admin/health/self-test.ts', 'app/admin/health/SelfTestPanel.tsx', 'app/admin/health/DeployPanel.tsx', 'app/admin/health/deploy-view.ts']) {
    it(`${rel} string literals`, () => {
      const hits = literals(read(rel)).map(scrub).filter((s) => FORBIDDEN.test(s));
      assert.deepEqual(hits, []);
    });
  }
});

describe('the deployed-build panel reads the relation, parsed at the boundary', () => {
  const marks = loadTs('app/admin/_ui/marks.ts');
  const deploy = loadTs('app/admin/health/deploy-view.ts', { '../_ui/marks': marks });
  const answer = (over = {}) => ({
    deployedCommit: 'a'.repeat(40),
    deployedShortCommit: 'aaaaaaa',
    builtAt: '2026-10-12T09:38:00.000Z',
    buildStale: false,
    relation: { mark: 'pass', text: '= main · 0 behind' },
    main: { status: 'identical', behindBy: 0, aheadBy: 0, commit: 'm'.repeat(40), checked: true },
    ...over,
  });

  it('a real getBuildStatus() answer for deployed = main parses to the pass line', async () => {
    const real = JSON.parse(JSON.stringify(await buildStatus(compareSays('identical', 0), 3 * DAY)));
    const view = deploy.parseDeployView(real);
    assert.ok(view, 'the route answer did not parse');
    assert.deepEqual(view.relation, { mark: 'pass', text: '= main · 0 behind' });
    assert.deepEqual(deploy.staleWord(view), { mark: 'pass', text: 'No — main has nothing this build lacks' });
  });

  it('behind main: stale is "Yes" with the count and a ◆, never age', () => {
    const view = deploy.parseDeployView(answer({ buildStale: true, relation: { mark: 'high', text: '≠ main · 1 behind' }, main: { status: 'behind', behindBy: 1, aheadBy: 0, commit: null, checked: true } }));
    assert.deepEqual(deploy.staleWord(view), { mark: 'high', text: 'Yes — main has 1 commit this build lacks' });
  });

  it('ahead of main: stale is "Yes" naming the commits main lacks — a real answer, never "No"', () => {
    const three = deploy.parseDeployView(answer({ buildStale: true, relation: { mark: 'high', text: '≠ main · 3 ahead' }, main: { status: 'ahead', behindBy: 0, aheadBy: 3, commit: null, checked: true } }));
    assert.ok(three, 'the route answer did not parse');
    assert.deepEqual(deploy.staleWord(three), { mark: 'high', text: 'Yes — this build has 3 commits main lacks' });
    const one = deploy.parseDeployView(answer({ buildStale: true, relation: { mark: 'high', text: '≠ main · 1 ahead' }, main: { status: 'ahead', behindBy: 0, aheadBy: 1, commit: null, checked: true } }));
    assert.deepEqual(deploy.staleWord(one), { mark: 'high', text: 'Yes — this build has 1 commit main lacks' });
  });

  it('uncompared: stale is cannot tell with the reason — never "No"', () => {
    const view = deploy.parseDeployView(answer({ buildStale: null, relation: { mark: 'notrun', text: 'cannot tell — the compare API answered 403' }, main: { status: 'unknown', behindBy: null, aheadBy: null, commit: null, checked: false, reason: 'the compare API answered 403' } }));
    assert.deepEqual(deploy.staleWord(view), { mark: 'notrun', text: 'Cannot tell — the compare API answered 403' });
  });

  it('an answer without a relation, or with an unknown mark, is unreadable (null), not a state', () => {
    const { relation: _r, ...old } = answer();
    assert.equal(deploy.parseDeployView(old), null, 'a pre-#6 answer must not parse');
    assert.equal(deploy.parseDeployView(answer({ relation: { mark: 'green', text: 'ok' } })), null);
    assert.equal(deploy.parseDeployView(answer({ main: { status: 'fresh' } })), null);
    assert.equal(deploy.parseDeployView(null), null);
    assert.ok(deploy.parseDeployView(answer()), 'control: the full answer parses');
  });

  it('the top bar takes its words from the relation and judges nothing by age', () => {
    const bar = read('app/admin/BuildStatusBar.tsx');
    assert.match(bar, /relation/);
    assert.ok(!/staleTone|Age only counts|Build is old/.test(bar), 'the top bar still judges the build by its age');
  });
});

describe('the self-test answer is parsed before the page reads it', () => {
  const marks = loadTs('app/admin/_ui/marks.ts');
  const view = loadTs('app/admin/health/self-test.ts', { '../_ui/marks': marks });

  it('a non-report is null — the page shows a failed read, never an empty list', () => {
    for (const bad of [null, [], {}, { ready: 'yes', checks: [] }, { ready: true }]) {
      assert.equal(view.parseSelfTestReport(bad), null, JSON.stringify(bad));
    }
  });

  it('a malformed check is dropped, so its roster row reads "Not checked", never "Passed"', () => {
    const r = view.parseSelfTestReport({ ready: true, missingRequired: [], checks: [{ id: 'db', status: 'green' }, { id: 'env', status: 'ok' }], duration: 5, fingerprint: 'f', generated_at: 't' });
    assert.deepEqual(r.checks.map((c) => c.id), ['env']);
    const db = view.rowsOf(r).find((x) => x.id === 'db');
    assert.equal(db.word, 'Not checked');
    assert.notEqual(view.headlineOf(r).mark, 'pass');
  });

  it('the readiness line: Ready only when ready; not ready names what is missing', () => {
    const base = { checks: [], duration: 1, fingerprint: 'f', generated_at: 't' };
    assert.deepEqual(view.readyLineOf({ ...base, ready: true, missingRequired: [] }), { mark: 'pass', text: 'Ready — every required variable is set' });
    assert.deepEqual(view.readyLineOf({ ...base, ready: false, missingRequired: ['DATABASE_URL'] }), { mark: 'blocker', text: 'Not ready — required not set: DATABASE_URL' });
    assert.equal(view.readyLineOf({ ...base, ready: false, missingRequired: [] }).mark, 'blocker');
  });
});

describe('the page: buttons not clickable divs, no colour states, gated server-side', () => {
  const src = ['app/admin/health/page.tsx', 'app/admin/health/SelfTestPanel.tsx', 'app/admin/health/DeployPanel.tsx'].map(read).join('\n');

  it('no div carries onClick; each expandable row is a button with aria-expanded and aria-controls', () => {
    assert.ok(!/<div[^>]*onClick/.test(src), 'a div still takes clicks');
    assert.match(src, /<button type="button" className="gt-check-h" aria-expanded=\{open\} aria-controls=\{regionId\}/);
  });

  it('the run is the owner\'s click: no self-test request on load, and the first label is "Run self-test"', () => {
    const panel = read('app/admin/health/SelfTestPanel.tsx');
    assert.ok(!/useAdminFetch\([^)]*\/api\/admin\/health/.test(panel), 'the self-test must not run on page load');
    assert.match(panel, /"Run self-test"/);
    assert.ok(!/All Systems Go|✓/.test(src), 'a pass glyph or "All Systems Go" before or outside a run');
  });

  it('the page checks the admin session on the server before mounting either panel', () => {
    assert.match(read('app/admin/health/page.tsx'), /getAdminLoginFromCookiesAsync\(await cookies\(\)\)/);
  });
});
