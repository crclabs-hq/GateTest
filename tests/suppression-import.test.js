'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { analyze, plan, run, toGlob } = require('../src/core/suppression-import');

const FIX = path.join(__dirname, 'fixtures', 'suppression-import', 'repo');
const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const copy = () => { const d = makeTempDir('supimp-'); fs.cpSync(FIX, d, { recursive: true }); return d; };
const lines = (r) => r.ignoreLines.map((l) => l.line);

test('snyk: excludes and CVE/GHSA ignores import; Snyk-only ids are NOT CHECKED with a reason', () => {
  const r = analyze(FIX);
  assert.ok(lines(r).includes('test/**'));
  assert.ok(lines(r).includes('**/*.min.js'));
  assert.ok(lines(r).includes('cve-feed:advisory:CVE-2021-23337'));
  assert.deepStrictEqual(r.acceptedRisks.map((x) => [x.id, x.until]), [['cve-feed:advisory:GHSA-jf85-cpcp-j695:minimist', '2030-06-30']]);
  const nc = r.notChecked.find((n) => n.entry.startsWith('SNYK-JS-LODASH-590103'));
  assert.ok(nc && /no GateTest equivalent/.test(nc.reason));
});

test('semgrepignore: globs map; negation and directives are NOT CHECKED', () => {
  const r = analyze(FIX);
  assert.ok(lines(r).includes('**/node_modules/**'));
  assert.ok(lines(r).includes('docs/**'));
  assert.ok(lines(r).includes('**/*.generated.ts'));
  assert.ok(r.notChecked.some((n) => n.entry === '!keep.generated.ts' && /negated/.test(n.reason)));
  assert.ok(r.notChecked.some((n) => n.entry.startsWith(':include')));
});

test('sonar: mapped rule becomes module@glob, wildcard rule a path, unmapped is NOT CHECKED, NOSONAR counted', () => {
  const r = analyze(FIX);
  assert.ok(lines(r).includes('secrets@src/fixtures/**'));
  assert.ok(lines(r).includes('src/gen/**'));
  assert.ok(lines(r).includes('**/legacy/**') && lines(r).includes('**/build/**'));
  assert.ok(r.notChecked.some((n) => /javascript:S1192/.test(n.entry) && /no mapped/.test(n.reason)));
  assert.deepStrictEqual(r.inline, { 'src/a.js': 2 });
});

test('control pair: every emitted line parses as a real rule in ignore-file.js, none warn', () => {
  const { parse } = require('../src/core/ignore-file');
  const text = analyze(FIX).ignoreLines.map((l) => l.line).join('\n');
  const parsed = parse(text);
  assert.deepStrictEqual(parsed.warnings, []);
  assert.strictEqual(parsed.rules.length, text.split('\n').length);
});

test('control: a repo with no sources imports nothing and says so (exit 1)', () => {
  const d = makeTempDir('supimp-empty-');
  const r = run(d, { json: true });
  assert.strictEqual(r.code, 1);
  assert.ok(JSON.parse(r.text).notChecked[0].reason.includes('nothing was imported'));
});

test('dry run writes nothing; real run writes once and a rerun adds nothing', () => {
  const d = copy();
  const dry = run(d, { dryRun: true });
  assert.ok(dry.text.includes('+ secrets@src/fixtures/**'));
  assert.ok(!fs.existsSync(path.join(d, '.gatetestignore')));
  assert.ok(!fs.existsSync(path.join(d, '.gatetest')));
  run(d, {});
  const first = fs.readFileSync(path.join(d, '.gatetestignore'), 'utf8');
  assert.ok(first.includes('# imported from .snyk: snyk exclude'));
  assert.ok(fs.existsSync(path.join(d, '.gatetest', 'accepted-risks.json')));
  const again = plan(d, analyze(d));
  assert.deepStrictEqual(again.ignoreAdd, []);
  assert.deepStrictEqual(again.risksAdd, []);
});

test('CLI: import-suppressions --dry-run --json', () => {
  const d = copy();
  const out = execFileSync('node', [BIN, 'import-suppressions', '--dry-run', '--json'], { cwd: d, encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
  const j = JSON.parse(out);
  assert.strictEqual(j.dryRun, true);
  assert.ok(j.notChecked.length > 0 && j.imported > 0);
  assert.ok(!fs.existsSync(path.join(d, '.gatetestignore')));
  const none = spawnSync('node', [BIN, 'import-suppressions'], { cwd: makeTempDir('supimp-x-'), encoding: 'utf8' });
  assert.strictEqual(none.status, 1);
});

test('toGlob', () => {
  assert.strictEqual(toGlob('/build/').glob, 'build/**');
  assert.strictEqual(toGlob('a/b.js').glob, 'a/b.js');
  assert.ok(toGlob('x@y').reason);
});
