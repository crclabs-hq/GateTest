'use strict';
/**
 * GT-C.19: the /account EU readiness card is fed by the account's own stored scan, judged by the engine builder.
 * Real engine on a tests/fixtures/eu-readiness fixture -> stored in the hosted shape (translateResult) -> the
 * account loader. Controls: a clean repo, a partial scan, a database error, and another account's scan.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { translateResult } = require('../website/app/lib/cli-engine-runner');
const { BUDGET_SKIP_REASON } = require('../website/app/lib/gate-verdict');
const { customerReason, EU_CARD_REASONS } = require('../website/app/lib/not-checked-copy');
const { loadAccountEuReadiness } = require('../website/app/lib/account-eu-readiness');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures/eu-readiness');
const MODS = 'dockerfile,kubernetes,terraform,webHeaders,cookieSecurity,secrets,security,ssrf,promptSafety,dependencies,logPii,crossFileTaint,tlsSecurity,secretRotation';
const ME = 'me@example.com';
const THEM = 'them@example.com';
const REPO = 'https://github.com/acme/widget';

/** Run the REAL engine on a fixture and return the modules in the shape the hosted scan stores in scans.results. */
function storedModulesFor(fixture, extraFile) {
  const dir = makeTempDir('gt-c19-');
  fs.cpSync(path.join(FIX, fixture), dir, { recursive: true });
  if (extraFile) fs.writeFileSync(path.join(dir, extraFile[0]), extraFile[1]);
  const run = spawnSync(process.execPath, [path.join(ROOT, 'bin/gatetest.js'), '--project', dir, '--module', MODS, '--json'],
    { encoding: 'utf8', timeout: 180000, env: { ...process.env, ...tempDirEnv(makeTempDir('gt-c19-t-')), GATETEST_NO_TELEMETRY: '1' } });
  const doc = JSON.parse(fs.readFileSync(JSON.parse(run.stdout).report, 'utf8'));
  return doc.results.map(translateResult);
}

const leaked = ['const k = "', 'AKIA', 'IOSFODNN7REALKEY1";\nrequire("child_process").exec("ls " + process.argv[2]);\n'];

/** Tenant-aware fake: rows are visible only for the e-mail the query filters on, and every query is recorded. */
function fakeSql(rows, { fail = false, failOn = null } = {}) {
  const queries = [];
  const sql = {
    queries,
    async transaction(build) {
      if (fail) throw new Error('connection refused');
      const out = build((strings, ...values) => ({ text: strings.join('?'), values }));
      return out.map((q) => {
        if (/set_config/.test(q.text)) return [];
        queries.push(q);
        assert.match(q.text, /LOWER\(customer_email\) = \?/);
        const mine = rows.filter((r) => r.customer_email === q.values[0]);
        if (/SELECT id, repo_url/.test(q.text)) {
          assert.doesNotMatch(q.text, /results/);
          return mine.sort((a, b) => b.completed_at - a.completed_at).slice(0, q.values[1]).map(({ id, repo_url, completed_at }) => ({ id, repo_url, completed_at }));
        }
        if (failOn === 'second') throw new Error('boom');
        return mine.filter((r) => r.id === q.values[1]).map(({ status, score, results }) => (/\bscore\b/.test(q.text) ? { status, score, results } : { status, results }));
      });
    },
  };
  return sql;
}
const row = (id, email, results, extra = {}) => ({ id, customer_email: email, repo_url: REPO, status: 'completed', score: 80, results, completed_at: new Date('2026-12-10T10:00:00Z'), ...extra });
const owns = async ({ email }) => ({ state: email === ME ? 'owned' : 'not_owned' });
const items = (r) => Object.fromEntries(Object.values(r.report.scorecards).flatMap((c) => c.items.map((i) => [i.id, i])));

describe('GT-C.19 account EU readiness from the stored scan', () => {
  const flawed = storedModulesFor('hosted-flawed', ['a.js', leaked.join('')]);
  const clean = storedModulesFor('hosted-clean', ['a.js', 'console.log(1);\n']);

  it('maps items to cited articles and to the real findings the engine made', async () => {
    const r = await loadAccountEuReadiness(fakeSql([row(1, ME, flawed)]), ME, { owns });
    assert.equal(r.state, 'ready');
    const it2 = items(r);
    assert.equal(it2['CRA-I.I.2b'].cite, 'Annex I Part I (2)(b)');
    assert.equal(it2['CRA-I.I.2b'].state, 'ADVISORY');
    const docker = it2['CRA-I.I.2b'].evidence.findings.find((f) => f.id === 'dockerfile:dockerfile:latest-tag:Dockerfile:1');
    assert.ok(docker, 'the real dockerfile finding decides the item');
    assert.deepEqual([docker.file, docker.line], ['Dockerfile', 1]);
    assert.equal(it2['AIA-10'].cite, 'Art. 10');
    assert.ok(it2['AIA-10'].evidence.findings.some((f) => f.id === 'secrets:secrets:a.js' && f.file === 'a.js' && f.line === 1));
    assert.notEqual(it2['AIA-10'].state, 'PASSED');
  });

  it('shows the repo and date it is based on, says the commit is not recorded, and keeps the not-legal-advice label', async () => {
    const r = await loadAccountEuReadiness(fakeSql([row(7, ME, flawed)]), ME, { owns });
    assert.equal(r.basis.repo, REPO);
    assert.equal(r.basis.completedAt, '2026-12-10T10:00:00.000Z');
    assert.equal(r.basis.commit, null);
    assert.match(r.basis.commitNote, /does not record a commit/);
    assert.match(r.report.notice, /not legal advice/);
  });

  it('artifact-fed items are NOT CHECKED with a reason on a hosted scan, never PASSED', async () => {
    const r = await loadAccountEuReadiness(fakeSql([row(1, ME, clean)]), ME, { owns });
    for (const id of ['AIA-11', 'AIA-13', 'CRA-I.II.1', 'CRA-I.II.7', 'CRA-I.I.2a']) {
      assert.equal(items(r)[id].state, 'NOT CHECKED', id);
      assert.match(items(r)[id].reasons.join(), /hosted scan stores no release artifact/);
    }
  });

  it('control: the clean repo passes the items its modules fully checked, with no findings', async () => {
    const r = await loadAccountEuReadiness(fakeSql([row(1, ME, clean)]), ME, { owns });
    assert.equal(items(r)['CRA-I.I.2b'].state, 'PASSED');
    assert.deepEqual(items(r)['CRA-I.I.2b'].evidence.findings, []);
    assert.equal(Object.values(items(r)).filter((i) => i.state === 'BLOCKED').length, 0);
  });

  it('a module that did not run, was cut or crashed makes its items NOT CHECKED', async () => {
    const cut = clean.map((m) => (m.name === 'dockerfile' ? { ...m, status: 'skipped', skipped: BUDGET_SKIP_REASON } : m));
    const crashed = clean.map((m) => (m.name === 'terraform' ? { ...m, crashed: 'boom' } : m));
    const absent = clean.filter((m) => m.name !== 'kubernetes');
    for (const results of [cut, crashed, absent]) {
      const r = await loadAccountEuReadiness(fakeSql([row(1, ME, results)]), ME, { owns });
      assert.equal(items(r)['CRA-I.I.2b'].state, 'NOT CHECKED');
      assert.match(items(r)['CRA-I.I.2b'].reasons.join(), /modules did not run/);
      assert.equal(r.withheld, results === absent ? null : 'PARTIAL');
    }
  });

  it('allow-list: only a genuine passed (or failed with stored findings) counts as run; every other shape is NOT CHECKED', async () => {
    const shapes = [{ name: 'dockerfile' }, { name: 'dockerfile', status: 'failed' }, { name: 'dockerfile', status: 'error' },
      { name: 'dockerfile', status: 'weird' }, null, { name: 'dockerfile', status: 'passed', crashed: 'x' }];
    for (const shape of shapes) {
      const results = clean.map((m) => (m.name === 'dockerfile' ? shape : m)).filter((m) => m !== null);
      const r = await loadAccountEuReadiness(fakeSql([row(1, ME, results)]), ME, { owns });
      assert.equal(items(r)['CRA-I.I.2b'].state, 'NOT CHECKED', JSON.stringify(shape));
    }
    const ok = await loadAccountEuReadiness(fakeSql([row(1, ME, clean)]), ME, { owns });
    assert.equal(items(ok)['CRA-I.I.2b'].state, 'PASSED');
    const nullEntry = await loadAccountEuReadiness(fakeSql([row(1, ME, [null, ...clean])]), ME, { owns });
    assert.equal(items(nullEntry)['CRA-I.I.2b'].state, 'PASSED');
  });

  it('a stored error finding is never BLOCKED (no confidence/standing stored): ADVISORY with the reason', async () => {
    const errs = clean.map((m) => (m.name === 'dockerfile' ? { ...m, status: 'failed', issues: 1, findings: [{ rule: 'dockerfile:x', severity: 'error', message: 'm', file: 'Dockerfile', line: 3 }] } : m));
    const r = await loadAccountEuReadiness(fakeSql([row(1, ME, errs)]), ME, { owns });
    assert.equal(items(r)['CRA-I.I.2b'].state, 'ADVISORY');
    assert.match(items(r)['CRA-I.I.2b'].reasons.join(), /no confidence or standing/);
    assert.equal(Object.values(items(r)).filter((i) => i.state === 'BLOCKED').length, 0);
  });

  it('a newer owned scan with an unreadable result is NOT CHECKED, not replaced by an older one', async () => {
    const rows = [row(1, ME, clean, { completed_at: new Date('2026-12-01T00:00:00Z') }), row(2, ME, null, { completed_at: new Date('2026-12-11T00:00:00Z') })];
    const r = await loadAccountEuReadiness(fakeSql(rows), ME, { owns });
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /no readable stored result/);
  });

  it('the result body is fetched for one owned row only, under the same tenant filter; a failing second read is NOT CHECKED', async () => {
    const sql = fakeSql([row(1, ME, clean)]);
    await loadAccountEuReadiness(sql, ME, { owns });
    assert.equal(sql.queries.length, 2);
    assert.deepEqual(sql.queries.map((q) => q.values[0]), [ME, ME]);
    const bad = await loadAccountEuReadiness(fakeSql([row(1, ME, clean)], { failOn: 'second' }), ME, { owns });
    assert.equal(bad.state, 'not_checked');
    assert.match(bad.reason, /could not be read/);
  });

  it('counted issues with no stored findings is NOT CHECKED, not a pass', async () => {
    const blind = clean.map((m) => (m.name === 'dockerfile' ? { ...m, issues: 3, findings: undefined } : m));
    const r = await loadAccountEuReadiness(fakeSql([row(1, ME, blind)]), ME, { owns });
    assert.equal(items(r)['CRA-I.I.2b'].state, 'NOT CHECKED');
  });

  it('no scan, a database error and an unowned repository are NOT CHECKED with a reason, never an empty pass', async () => {
    for (const [sql, o, re] of [
      [fakeSql([]), owns, /No finished scan/],
      [fakeSql([], { fail: true }), owns, /could not be read/],
      [fakeSql([row(1, ME, clean)]), async () => ({ state: 'not_owned' }), /own/],
      [fakeSql([row(1, ME, clean)]), async () => { throw new Error('x'); }, /own/],
    ]) {
      const r = await loadAccountEuReadiness(sql, ME, { owns: o });
      assert.equal(r.state, 'not_checked');
      assert.match(r.reason, re);
      assert.equal(r.report, undefined);
    }
  });

  it('tenant: only the session account is queried; another account\'s scan is never read', async () => {
    const sql = fakeSql([row(1, THEM, flawed), row(2, ME, clean, { repo_url: 'https://github.com/acme/mine' })]);
    const r = await loadAccountEuReadiness(sql, ` ${ME.toUpperCase()} `, { owns });
    assert.equal(r.basis.scanId, '2');
    assert.deepEqual(sql.queries.map((q) => q.values[0]), [ME, ME]);
    const onlyThem = await loadAccountEuReadiness(fakeSql([row(1, THEM, flawed)]), ME, { owns });
    assert.equal(onlyThem.state, 'not_checked');
    assert.match(onlyThem.reason, /No finished scan/);
  });

  it('wiring: /account draws the panel from the verified session e-mail only', () => {
    const page = fs.readFileSync(path.join(ROOT, 'website/app/account/page.tsx'), 'utf8');
    assert.match(page, /<EuReadinessPanel email=\{account\.state === "verified" \? account\.email : null\} \/>/);
    assert.doesNotMatch(page, /panelRows/);
    const panel = fs.readFileSync(path.join(ROOT, 'website/app/account/EuReadinessPanel.tsx'), 'utf8');
    assert.match(panel, /Not legal advice|data\.report\.notice/);
  });

  it('a cut scan is NOT CHECKED whatever score is stored; a null score (the only stored sign of several incomplete scans) never renders PASSED', async () => {
    const cut = clean.map((m) => (m.name === 'dockerfile' ? { ...m, status: 'skipped', skipped: BUDGET_SKIP_REASON } : m));
    for (const score of [100, null, 0]) {
      const r = await loadAccountEuReadiness(fakeSql([row(1, ME, cut, { score })]), ME, { owns });
      assert.equal(items(r)['CRA-I.I.2b'].state, 'NOT CHECKED');
      assert.ok(r.withheld);
    }
  });

  it('control: an otherwise clean full result with score null shows no PASSED item; the same row with a real score does', async () => {
    const nulled = await loadAccountEuReadiness(fakeSql([row(1, ME, clean, { score: null })]), ME, { owns });
    assert.equal(nulled.withheld, 'NOT_CHECKED');
    assert.equal(Object.values(items(nulled)).filter((i) => i.state === 'PASSED').length, 0);
    assert.match(items(nulled)['CRA-I.I.2b'].reasons.join(), /not a full pass/);
    const real = await loadAccountEuReadiness(fakeSql([row(1, ME, clean, { score: 90 })]), ME, { owns });
    assert.equal(real.withheld, null);
    assert.equal(items(real)['CRA-I.I.2b'].state, 'PASSED');
    for (const r of [nulled, real]) assert.ok(!JSON.stringify(r).includes('"score"'), 'the number is never returned');
  });

  it('a userinfo in the stored repository URL is not printed', async () => {
    for (const [raw, shown] of [['https://tok:secret@github.com/acme/widget', 'https://github.com/acme/widget'], ['https://user:p@ss@github.com/a/b', 'https://github.com/a/b'],
      ['git@github.com:a/b', 'git@github.com:a/b'], ['https://github.com/a@b/c', 'https://github.com/a@b/c']]) {
      const r = await loadAccountEuReadiness(fakeSql([row(1, ME, clean, { repo_url: raw })]), ME, { owns });
      assert.equal(r.basis.repo, shown, raw);
    }
  });

  it('every reason the card can print is an allow-listed sentence the one helper returns whole; stored text is neutralised', () => {
    for (const text of Object.values(EU_CARD_REASONS)) assert.equal(customerReason(text), text);
    assert.equal(customerReason('ANTHROPIC_API_KEY not set at /var/lib/x'), customerReason(undefined));
    const panel = fs.readFileSync(path.join(ROOT, 'website/app/account/EuReadinessPanel.tsx'), 'utf8');
    assert.match(panel, /customerReason\(data\.reason\)/);
    assert.match(panel, /isFindingFilePath\(f\.file\)/);
    assert.match(panel, /This scan is not a full pass, so no item is shown as passed\. Problems it did find are still listed\./);
    assert.doesNotMatch(panel, /data\.withheld\.toLowerCase/);
  });
});
