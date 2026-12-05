'use strict';

// GT-F.263 / KI 200 (Sazvy recall gaps, 2026-11-21):
//   1. Null JSON files — JSON.parse('null') succeeds silently on truncated/corrupt
//      config or data files. Non-test JSON files whose root document is literal
//      `null` now emit an advisory `json:null-document:<rel>` warning while valid
//      JSON objects/arrays (including `{ "v": null }`) and test fixtures stay quiet.
//   2. Rate divided by epoch — dividing a count/value by an absolute Unix epoch
//      timestamp (`count / Date.now()`, `count / (Date.now() / 1000)`,
//      `count / time.time()`) instead of an elapsed duration (`Date.now() - start`)
//      now emits `datetime-bug:divide-by-epoch:<rel>:<line>`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SyntaxModule = require('../src/modules/syntax');
const DatetimeBugModule = require('../src/modules/datetime-bug');
const { findJsEpochDivisions, findPyEpochDivisions } = require('../src/core/datetime-epoch-rate');

function makeTempProject(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f263-recall-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf-8');
  }
  return root;
}

function makeResultSink() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, meta = {}) {
      checks.push({ name, passed, ...meta });
    },
    addInfo() {},
  };
}

describe('GT-F.263 / KI 200: null JSON document recall (src/core/syntax-json.js)', () => {
  it('MUST FIRE: non-test .json file containing literal null emits json:null-document warning', async () => {
    const root = makeTempProject({
      'config/settings.json': 'null\n',
      'data/state.json': '\uFEFF  null  ',
    });
    try {
      const sink = makeResultSink();
      await new SyntaxModule().run(sink, { projectRoot: root });
      const failures = sink.checks.filter((c) => !c.passed && c.name.startsWith('json:null-document:'));
      assert.equal(failures.length, 2);
      assert.deepEqual(failures.map((f) => f.file).sort(), ['config/settings.json', 'data/state.json']);
      for (const f of failures) assert.equal(f.severity, 'warning');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('QUIET CONTROLS: valid JSON objects/arrays with null fields, JSONC tsconfig, and test fixtures stay quiet', async () => {
    const root = makeTempProject({
      'config/valid.json': '{"enabled": true, "cursor": null}\n',
      'data/empty-list.json': '[]\n',
      'tsconfig.json': '// comment\n{"compilerOptions": {"strict": true,}}\n',
      'tests/fixtures/null-payload.json': 'null\n',
    });
    try {
      const sink = makeResultSink();
      await new SyntaxModule().run(sink, { projectRoot: root });
      const nullHits = sink.checks.filter((c) => !c.passed && c.name.startsWith('json:null-document:'));
      assert.deepEqual(nullHits, []);
      const jsonPasses = sink.checks.filter((c) => c.passed && c.name.startsWith('json:'));
      assert.equal(jsonPasses.length, 4);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('MUST FIRE: genuinely malformed JSON still reports syntax failure (no regression)', async () => {
    const root = makeTempProject({ 'config/broken.json': '{"a": 1,}\n' });
    try {
      const sink = makeResultSink();
      await new SyntaxModule().run(sink, { projectRoot: root });
      const failed = sink.checks.filter((c) => !c.passed && c.name === 'json:config/broken.json');
      assert.equal(failed.length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('GT-F.263 / KI 200: rate divided by epoch recall (src/core/datetime-epoch-rate.js)', () => {
  it('MUST FIRE (JS/TS): direct and unit-scaled division by Date.now() / new Date().getTime()', () => {
    const src = [
      'const r1 = count / Date.now();',
      'const r2 = total / (Date.now() / 1000);',
      'const r3 = bytes / new Date().getTime();',
      'const r4 = reqs / (new Date().getTime() * 1e-3);',
      'let r5 = count;',
      'r5 /= Date.now();',
    ].join('\n');
    const hits = findJsEpochDivisions(src);
    assert.deepEqual(hits.map((h) => h.line), [1, 2, 3, 4, 6]);
  });

  it('QUIET CONTROLS (JS/TS): elapsed durations, numerator conversions, strings, comments, regexes', () => {
    const src = [
      'const sec = Date.now() / 1000;',
      'const days = Math.floor(Date.now() / 86400000);',
      'const rps = count / (Date.now() - startedAt);',
      'const rps2 = count / Math.max(1, Date.now() - startMs);',
      'const rps3 = count / ((Date.now() - t0) / 1000);',
      'const rps4 = count / (new Date().getTime() - start);',
      'const url = "https://example.com/" + Date.now();',
      '// const bad = count / Date.now();',
      '/* const bad2 = count / (Date.now() / 1000); */',
      'const re = /Date\\.now\\(\\)/;',
    ].join('\n');
    assert.deepEqual(findJsEpochDivisions(src), []);
  });

  it('MUST FIRE (Python): direct and unit-scaled division by time.time() / time.time_ns()', () => {
    const src = [
      'rate = count / time.time()',
      'rate2 = total / (time.time() / 60)',
      'rate3 = count // time.time_ns()',
      'rate4 = total / (time.time() * 1000)',
    ].join('\n');
    const hits = findPyEpochDivisions(src);
    assert.deepEqual(hits.map((h) => h.line), [1, 2, 3, 4]);
  });

  it('QUIET CONTROLS (Python): elapsed durations, numerator conversions, strings, comments, docstrings', () => {
    const src = [
      '"""example: rate = count / time.time()"""',
      'mins = time.time() / 60',
      'hours = int(time.time() // 3600)',
      'rps = count / (time.time() - started_at)',
      'rps2 = count / max(1, time.time() - t0)',
      'msg = "count / time.time()"',
      '# bad = count / time.time()',
    ].join('\n');
    assert.deepEqual(findPyEpochDivisions(src), []);
  });

  it('DatetimeBugModule end-to-end: fires warning on shipped code, info in tests, respects datetime-ok', async () => {
    const root = makeTempProject({
      'src/metrics.js': [
        'const badRate = count / Date.now();',
        'const goodRate = count / (Date.now() - startedAt);',
        'const suppressed = count / Date.now(); // datetime-ok',
      ].join('\n'),
      'src/metrics.py': [
        'bad_rate = count / time.time()',
        'good_rate = count / (time.time() - start)',
        'suppressed = count / time.time()  # datetime-ok',
      ].join('\n'),
      'tests/metrics.test.js': 'const sample = count / Date.now();\n',
    });
    try {
      const sink = makeResultSink();
      await new DatetimeBugModule().run(sink, { projectRoot: root });
      const hits = sink.checks.filter((c) => !c.passed && c.name.startsWith('datetime-bug:divide-by-epoch:'));
      assert.equal(hits.length, 3);
      const byFile = Object.fromEntries(hits.map((h) => [h.file, h]));
      assert.equal(byFile['src/metrics.js'].line, 1);
      assert.equal(byFile['src/metrics.js'].severity, 'warning');
      assert.equal(byFile['src/metrics.py'].line, 1);
      assert.equal(byFile['src/metrics.py'].severity, 'warning');
      assert.equal(byFile['tests/metrics.test.js'].line, 1);
      assert.equal(byFile['tests/metrics.test.js'].severity, 'info');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
