'use strict';
// GT-C.25: every imported competitor suppression becomes an EXPIRING GateTest mute.
// Real import on a fixture, then the real file loader (ignore-file.load) and the real
// per-finding path (TestResult.addCheck). The clock is injected, nothing sleeps.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { TestResult } = require('../src/core/runner');
const ignoreFile = require('../src/core/ignore-file');
const { buildOverrideMatcher } = require('../src/core/accept-risk');
const { run, runCli, parseExpiresDays } = require('../src/core/suppression-import');

const FIX = path.join(__dirname, 'fixtures', 'suppression-import', 'repo');
const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const IMPORT_DAY = new Date(Date.UTC(2026, 11, 13)); // 2026-12-13
const LAST_DAY = Date.UTC(2027, 2, 13, 12);          // import + 90 days: still muted
const NEXT_DAY = Date.UTC(2027, 2, 14, 1);           // the day after: expired
const copy = () => { const d = makeTempDir('c25-'); fs.cpSync(FIX, d, { recursive: true }); return d; };
const imported = (d) => { run(d, { now: IMPORT_DAY }); return d; };
const read = (d) => fs.readFileSync(path.join(d, '.gatetestignore'), 'utf8');

/** The real engine path: one finding recorded on a TestResult wired to the real file loader at `now`. */
function verdict(d, now, module, name, file) {
  const matcher = ignoreFile.load(d, null, { now });
  const r = new TestResult(module, { blockThreshold: 0.7, ignoreMatcher: matcher });
  r.addCheck(name, false, { severity: 'error', file, message: 'boom', confidence: 0.95 });
  return { muted: r.suppressedChecks.length === 1 && r.blockingErrorChecks.length === 0, blocks: r.blockingErrorChecks.length === 1, matcher };
}

test('.semgrepignore: docs/** is muted until import + 90 days, then blocks again and says it expired', () => {
  const d = imported(copy());
  assert.match(read(d), /^docs\/\*\* until=2027-03-13 reason="semgrepignore \/docs \(imported 2026-12-13\)"$/m);
  assert.ok(verdict(d, IMPORT_DAY.getTime() + 86400000, 'codeQuality', 'codeQuality:x', 'docs/guide.js').muted);
  assert.ok(verdict(d, LAST_DAY, 'codeQuality', 'codeQuality:x', 'docs/guide.js').muted);
  const after = verdict(d, NEXT_DAY, 'codeQuality', 'codeQuality:x', 'docs/guide.js');
  assert.ok(after.blocks && !after.muted);
  assert.match(after.matcher.expiredNote({ module: 'codeQuality', ruleKey: 'codeQuality:x', file: 'docs/guide.js' }), /mute expired on 2027-03-13/);
  assert.ok(after.matcher.usage(null, null, null).warnings.some((w) => /mute expired on 2027-03-13/.test(w.reason)));
});

test('sonar: exclusions and multicriteria (module-scoped and all-rules) expire; an unmapped rule stays NOT CHECKED', () => {
  const d = imported(copy());
  const text = read(d);
  for (const t of ['build/** until=2027-03-13', '**/legacy/** until=2027-03-13', 'secrets@src/fixtures/** until=2027-03-13', 'src/gen/** until=2027-03-13']) assert.ok(text.includes(t), t);
  assert.ok(verdict(d, LAST_DAY, 'secrets', 'secrets:apiKey', 'src/fixtures/k.js').muted);
  assert.ok(verdict(d, LAST_DAY, 'deadCode', 'deadCode:x', 'src/gen/a.js').muted);
  assert.ok(verdict(d, NEXT_DAY, 'secrets', 'secrets:apiKey', 'src/fixtures/k.js').blocks);
  assert.ok(verdict(d, NEXT_DAY, 'deadCode', 'deadCode:x', 'src/gen/a.js').blocks);
  assert.ok(run(copy(), { dryRun: true, json: true, now: IMPORT_DAY }).text.includes('javascript:S1192'));
});

test('.snyk: undated ignore and excludes get the default; a dated ignore keeps its own date, as an accepted risk and as an advisory-wide line', () => {
  const d = imported(copy());
  assert.match(read(d), /^cve-feed:advisory:CVE-2021-23337 until=2027-03-13 /m);
  assert.match(read(d), /^test\/\*\* until=2027-03-13 /m);
  const f = ['cveFeed', 'cve-feed:advisory:CVE-2021-23337:lodash', 'package.json'];
  assert.ok(verdict(d, LAST_DAY, ...f).muted, 'the advisory line mutes the real runner finding id');
  assert.ok(verdict(d, NEXT_DAY, ...f).blocks);
  const risks = JSON.parse(fs.readFileSync(path.join(d, '.gatetest', 'accepted-risks.json'), 'utf8'));
  const id = 'cveFeed:cve-feed:advisory:GHSA-jf85-cpcp-j695:minimist';
  assert.strictEqual(buildOverrideMatcher(risks, { now: new Date(Date.UTC(2027, 11, 12)) }).match(id).expired, false);
  assert.strictEqual(buildOverrideMatcher(risks, { now: new Date(Date.UTC(2027, 11, 14)) }).match(id).expired, true);
  const w = makeTempDir('c25-wild-');
  fs.writeFileSync(path.join(w, '.snyk'), "ignore:\n  CVE-2020-1111:\n    - '*':\n        reason: ok\n        expires: 2027-01-31T00:00:00.000Z\n");
  run(w, { now: IMPORT_DAY });
  assert.match(read(w), /^cve-feed:advisory:CVE-2020-1111 until=2027-01-31 /m);
  const wf = ['cveFeed', 'cve-feed:advisory:CVE-2020-1111:x', 'package.json'];
  assert.ok(verdict(w, Date.UTC(2027, 0, 31, 12), ...wf).muted);
  assert.ok(verdict(w, Date.UTC(2027, 1, 1), ...wf).blocks);
});

test('control: an old undated .gatetestignore line still mutes forever; a malformed date mutes nothing and warns', () => {
  const d = makeTempDir('c25-ctl-');
  fs.writeFileSync(path.join(d, '.gatetestignore'), 'docs/**\nvendor/** until=soon\n');
  assert.ok(verdict(d, Date.UTC(2099, 0, 1), 'codeQuality', 'codeQuality:x', 'docs/a.js').muted);
  const bad = verdict(d, IMPORT_DAY.getTime(), 'codeQuality', 'codeQuality:x', 'vendor/a.js');
  assert.ok(bad.blocks);
  assert.ok(bad.matcher.warnings.some((w) => /unreadable mute expiry/.test(w.reason)));
});

test('re-import is idempotent: no duplicate, no extension of an expired or an undated line', () => {
  const d = imported(copy());
  const first = read(d);
  const later = run(d, { now: new Date(Date.UTC(2027, 5, 1)) }); // after every default expiry
  assert.strictEqual(read(d), first, 'an expired line is not re-extended');
  assert.match(later.text, /KEPT docs\/\*\*: already in \.gatetestignore and expired 2027-03-13 \(it mutes nothing\)/);
  const o = copy();
  fs.writeFileSync(path.join(o, '.gatetestignore'), 'docs/**\n');
  const r = run(o, { now: IMPORT_DAY });
  assert.strictEqual((read(o).match(/^docs\/\*\*/gm) || []).length, 1);
  assert.match(r.text, /KEPT docs\/\*\*: already in \.gatetestignore and has no expiry/);
});

test('--expires-days: positive whole number, capped at 365; a bad value imports nothing (exit 2)', () => {
  assert.deepStrictEqual(parseExpiresDays([]), { days: 90, capped: false });
  assert.deepStrictEqual(parseExpiresDays(['--expires-days', '30']), { days: 30, capped: false });
  assert.deepStrictEqual(parseExpiresDays(['--expires-days=400']), { days: 365, capped: true });
  for (const bad of ['0', '-5', '1.5', 'abc', '', '1e3']) assert.ok(parseExpiresDays(['--expires-days', bad]).error, bad);
  assert.ok(parseExpiresDays(['--expires-days']).error);
  const d = copy();
  assert.strictEqual(runCli(d, ['--expires-days', '0']).code, 2);
  assert.ok(!fs.existsSync(path.join(d, '.gatetestignore')));
  const r = run(copy(), { now: IMPORT_DAY, expiresDays: 30, json: true });
  const j = JSON.parse(r.text);
  assert.ok(j.ignoreLines.some((l) => l.until === '2027-01-12' && l.untilSource === 'default'));
  assert.ok(j.ignoreLines.every((l) => /until=\d{4}-\d{2}-\d{2}/.test(l.text)));
});

test('CLI: gatetest import-suppressions --expires-days 30 writes only dated lines; a bad flag exits 2', () => {
  const d = copy();
  const out = spawnSync('node', [BIN, 'import-suppressions', '--expires-days', '30'], { cwd: d, encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
  assert.strictEqual(out.status, 0, out.stderr);
  const rules = read(d).split('\n').filter((l) => l && !l.startsWith('#'));
  assert.ok(rules.length > 0 && rules.every((l) => / until=\d{4}-\d{2}-\d{2} /.test(l)));
  const bad = spawnSync('node', [BIN, 'import-suppressions', '--expires-days', 'x'], { cwd: copy(), encoding: 'utf8' });
  assert.strictEqual(bad.status, 2);
});
