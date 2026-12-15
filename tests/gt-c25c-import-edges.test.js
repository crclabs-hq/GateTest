'use strict';
// GT-C.25 follow-up: edges of importing other scanners' suppressions. Each item has a pair:
// the case that must suppress and the neighbouring case that must not. Real import, real loader.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const ignoreFile = require('../src/core/ignore-file');
const { analyze, run, runCli } = require('../src/core/suppression-import');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const NOW = new Date(Date.UTC(2026, 11, 13)); // 2026-12-13
const snyk = (body) => { const d = makeTempDir('c25c-'); fs.writeFileSync(path.join(d, '.snyk'), body); return d; };
const entry = (id, p, expires) => `ignore:\n  ${id}:\n    - '${p}':\n        reason: r\n${expires === undefined ? '' : `        expires: ${expires}\n`}`;
const A = (d) => analyze(d, { now: NOW });
const hit = (text, file) => ignoreFile.parse(text).matches({ module: 'codeQuality', ruleKey: 'codeQuality:x', file });

test('1. --help prints usage, exits 0 and touches nothing; the same command without it still imports', () => {
  const d = makeTempDir('c25c-help-');
  fs.writeFileSync(path.join(d, '.semgrepignore'), 'docs/\n');
  for (const flag of ['--help', '-h', '--dry-run --help']) {
    const o = spawnSync('node', [BIN, 'import-suppressions', ...flag.split(' ')], { cwd: d, encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
    assert.strictEqual(o.status, 0, flag);
    assert.match(o.stdout, /^Usage: gatetest import-suppressions/m);
    assert.deepStrictEqual(fs.readdirSync(d), ['.semgrepignore'], `${flag} wrote nothing`);
  }
  assert.strictEqual(runCli(d, ['--help']).code, 0);
  const real = spawnSync('node', [BIN, 'import-suppressions'], { cwd: d, encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
  assert.strictEqual(real.status, 0);
  assert.ok(fs.existsSync(path.join(d, '.gatetestignore')), 'control: without --help it imports');
});

test('2. "**/" matches zero directories at the root, on segments only', () => {
  const t = '**/x/**\n**/*.min.js\na/**/b\n';
  for (const f of ['x/a.js', 'app.min.js', 'a/b', 'q/x/a.js', 'q/r/x/a.js', 'dir/app.min.js', 'a/c/d/b']) assert.ok(hit(t, f), `${f} must be muted`);
  // neighbours that must stay visible: a substring or suffix of a segment is not the segment
  for (const f of ['ax/a.js', 'xx/a.js', 'x.js', 'app.min.jsx', 'app.min.js.map', 'myapp.min.jsx', 'ab', 'a/bb', 'aa/b', 'a/b/c']) assert.ok(!hit(t, f), `${f} must NOT be muted`);
  assert.ok(!hit('a**/b\n', 'b'), 'a**/b: ** is not a whole segment, so no zero-dir form');
  assert.ok(!hit('x/**\n', 'y/x/a.js'), 'control: an anchored x/** stays anchored');
  assert.ok(hit('x/**\n', 'x/a.js'));
});

test('2. the zero-directory form works scoped (module@glob) and respects until=', () => {
  const t = 'secrets@**/fixtures/** until=2027-01-31\n';
  const m = ignoreFile.parse(t, {});
  assert.ok(m.warnings.length === 0);
  assert.ok(m.matches({ module: 'secrets', ruleKey: 'secrets:k', file: 'fixtures/k.js' }));
  assert.ok(!m.matches({ module: 'secrets', ruleKey: 'secrets:k', file: 'afixtures/k.js' }));
  assert.ok(!m.matches({ module: 'deadCode', ruleKey: 'deadCode:k', file: 'fixtures/k.js' }));
});

test('2. more than six "**/" segments are refused with a warning, never half-applied', () => {
  const m = ignoreFile.parse('**/a/**/b/**/c/**/d/**/e/**/f/**/g/**/h\n');
  assert.strictEqual(m.rules.length, 0);
  assert.match(m.warnings[0].reason, /more than 6/);
  assert.strictEqual(ignoreFile.parse('**/a/**/b/**/c\n').warnings.length, 0);
});

test('3. a Snyk date more than 365 days out is capped; a date inside the cap is kept as is', () => {
  const far = A(snyk(entry('CVE-2020-1111', '*', '2099-01-01T00:00:00.000Z')));
  assert.strictEqual(far.ignoreLines[0].until, '2027-12-13');
  assert.match(far.ignoreLines[0].comment, /capped to 365 days/);
  const pk = A(snyk(entry('CVE-2020-1111', 'a > lodash', '2099-01-01')));
  assert.strictEqual(pk.acceptedRisks[0].until, '2027-12-13');
  assert.strictEqual(A(snyk(entry('CVE-2020-1111', '*', '2027-12-13'))).ignoreLines[0].until, '2027-12-13');
  assert.strictEqual(A(snyk(entry('CVE-2020-1111', '*', '2027-06-01'))).ignoreLines[0].until, '2027-06-01');
  assert.ok(!/capped/.test(A(snyk(entry('CVE-2020-1111', '*', '2027-06-01'))).ignoreLines[0].comment));
});

test('4. an unreadable Snyk date is skipped and named; it is never written as until: garbage or without an end', () => {
  for (const bad of ['garbage', '2026-02-30', '2026-13-01', '31/12/2026', '2027-01-01T25:00:00Z', 'tomorrow']) {
    const d = snyk(entry('CVE-2020-1111', 'a > lodash', `'${bad}'`));
    const r = A(d);
    assert.strictEqual(r.ignoreLines.length + r.acceptedRisks.length, 0, bad);
    assert.ok(r.notChecked.some((n) => n.entry.startsWith('CVE-2020-1111') && /Snyk expiry/.test(n.reason)), bad);
    const out = run(d, { now: NOW });
    assert.ok(!fs.existsSync(path.join(d, '.gatetestignore')), bad);
    assert.match(out.text, /NOT CHECKED \[\.snyk\] CVE-2020-1111/);
  }
  const w = snyk(entry('CVE-2020-1111', '*', "'garbage'"));
  run(w, { now: NOW });
  assert.ok(!fs.existsSync(path.join(w, '.gatetestignore')) || !/garbage/.test(fs.readFileSync(path.join(w, '.gatetestignore'), 'utf8')));
  assert.strictEqual(A(snyk(entry('CVE-2020-1111', '*', '2027-01-01'))).ignoreLines[0].until, '2027-01-01', 'control: a good date still imports');
  assert.strictEqual(A(snyk(entry('CVE-2020-1111', '*'))).ignoreLines.length, 1, 'control: no date at all still imports (default expiry)');
});

test('5. the UTC rule: an instant never maps to a later day than the source, and offsets are honoured', () => {
  const until = (v) => A(snyk(entry('CVE-2020-1111', '*', `'${v}'`))).ignoreLines[0].until;
  assert.strictEqual(until('2027-01-31'), '2027-01-31');
  assert.strictEqual(until('2027-01-31T00:00:00.000Z'), '2027-01-31', 'midnight UTC is the day Snyk picked');
  assert.strictEqual(until('2027-01-31T00:00:01Z'), '2027-01-30', 'after midnight UTC: the day before, never extended');
  assert.strictEqual(until('2027-01-31T23:59:59Z'), '2027-01-30');
  assert.strictEqual(until('2027-01-31T23:00:00-05:00'), '2027-01-31', '= Feb 1 04:00Z: the day before it, Jan 31 (slice(0,10) would also say Jan 31 here)');
  assert.strictEqual(until('2027-01-31T01:00:00+05:00'), '2027-01-29', '= Jan 30 20:00Z: the day before it; slice(0,10) would say Jan 31, a day past the source');
  assert.strictEqual(until('2027-01-31T00:00:00+02:00'), '2027-01-29', '= Jan 30 22:00Z: the day before it');
  assert.strictEqual(until('2027-01-31 00:00:00'), '2027-01-31', 'no zone is UTC');
});

test('6. several Snyk paths: each is imported on its own package; a repeat of one package keeps the earlier date and is named', () => {
  const d = snyk(['ignore:', '  CVE-2020-1111:', "    - 'a > b > lodash@4.17.15':", '        reason: r1', '        expires: 2027-03-01',
    "    - 'x > lodash':", '        reason: r2', '        expires: 2027-06-01',
    "    - 'a > minimist@1.2.0':", '        reason: r3', '        expires: 2027-02-01',
    "    - '@scope/pkg@2.0.0':", '        reason: r4', '        expires: 2027-02-01', ''].join('\n'));
  const r = A(d);
  const ids = r.acceptedRisks.map((x) => `${x.id.split(':').slice(-1)[0]}=${x.until}`).sort();
  assert.deepStrictEqual(ids, ['@scope/pkg=2027-02-01', 'lodash=2027-03-01', 'minimist=2027-02-01']);
  assert.ok(r.acceptedRisks.some((x) => x.id === 'cveFeed:cve-feed:advisory:CVE-2020-1111:lodash' && x.until === '2027-03-01'), 'version stripped; earlier date kept');
  assert.ok(r.acceptedRisks.some((x) => x.id === 'cveFeed:cve-feed:advisory:CVE-2020-1111:@scope/pkg'), 'scoped package keeps its scope');
  assert.strictEqual(r.acceptedRisks.length, 3);
  assert.ok(r.notChecked.some((n) => /x > lodash/.test(n.entry) && /earlier expiry \(2027-03-01\)/.test(n.reason)), 'the repeated path is named');
  assert.ok(!r.acceptedRisks.some((x) => x.until === '2027-06-01'), 'the later date is never used');
});

test('6. two path-less (wildcard) ignores for one advisory keep the earlier date; different advisories stay separate', () => {
  const d = snyk(['ignore:', '  CVE-2020-1111:', "    - '*':", '        expires: 2027-06-01', "    - 'q':", '        expires: 2027-01-15',
    '  CVE-2020-2222:', "    - '*':", '        expires: 2027-06-01', ''].join('\n'));
  const r = A(d);
  const w = r.ignoreLines.filter((l) => l.line === 'cve-feed:advisory:CVE-2020-1111');
  assert.strictEqual(w.length, 1);
  assert.strictEqual(r.ignoreLines.find((l) => l.line === 'cve-feed:advisory:CVE-2020-2222').until, '2027-06-01');
  assert.strictEqual(r.acceptedRisks.length, 1, 'the "q" path is its own package');
});
