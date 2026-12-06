'use strict';

/**
 * Red-first regression tests for incremental 1-hop neighborhood scoping in
 * CrossFileTaintModule (`src/modules/cross-file-taint.js` +
 * `src/core/cross-file-taint-scope.js`).
 *
 * When `--file` / `--diff` sets `_incrementalContext.changedFilesAbs`,
 * crossFileTaint only needs to analyse changed JS/TS files and their direct
 * 1-hop relative import/importer neighbors (plus lazy escape-helper reads),
 * avoiding full-tree analysis on thousands of unrelated files while keeping
 * every Phase 2a/2b/2c finding touching a changed file intact.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CrossFileTaintModule = require('../src/modules/cross-file-taint');
const { TestResult } = require('../src/core/runner');

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cft-inc-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runModule(dir, changedRel = null) {
  const mod = new CrossFileTaintModule();
  if (Array.isArray(changedRel)) {
    mod._incrementalContext = {
      changedFilesAbs: new Set(changedRel.map((f) => path.resolve(dir, f))),
      changedFilesRel: changedRel.slice(),
      projectRoot: dir,
    };
  }
  const result = new TestResult('crossFileTaint');
  result.start();
  await mod.run(result, { projectRoot: dir });
  return result;
}

function summaryCheck(result) {
  return result.checks.find((c) => c.name === 'cross-file-taint:summary');
}

function sinkChecks(result) {
  return result.checks.filter((c) => !c.passed && (c.name.startsWith('taint:sink:') || c.name.startsWith('cross-file-taint:sink:')));
}

const DB_HELPER = [
  'function runQuery(name) {',
  '  return pool.query("SELECT * FROM users WHERE name = \'" + name + "\'");',
  '}',
  'module.exports = { runQuery };',
  '',
].join('\n');

const ROUTE_CALLER = [
  'const { runQuery } = require("./db");',
  'app.get("/u", async (req, res) => {',
  '  const rows = await runQuery(req.query.name);',
  '  res.json(rows);',
  '});',
  '',
].join('\n');

const TAINT_EXPORTER = [
  'const userCode = req.body.code;',
  'module.exports = { userCode };',
  '',
].join('\n');

const TAINT_IMPORTER_SINK = [
  'const { userCode } = require("./source");',
  'function run(req) {',
  '  const tag = req.query.tag;',
  '  eval(userCode + tag);',
  '}',
  'module.exports = { run };',
  '',
].join('\n');

const JSON_CORE_ESCAPER = [
  'const ESCAPES: Array<[string, string]> = [',
  '  [\'<\', \'\\\\u003c\'], [\'>\', \'\\\\u003e\'], [\'&\', \'\\\\u0026\'], [\'\\u2028\', \'\\\\u2028\'], [\'\\u2029\', \'\\\\u2029\'],',
  '];',
  'export function jsonCore(value: unknown): string {',
  '  let out = JSON.stringify(value);',
  '  for (const [from, to] of ESCAPES) out = out.split(from).join(to);',
  '  return out;',
  '}',
  '',
].join('\n');

const JSON_WRAP_ESCAPER = [
  'import { jsonCore } from \'./json-core\';',
  'export function detailScript(loopId: string): string {',
  '  return `(function(){ const ID = ${jsonCore(loopId)}; })()`;',
  '}',
  '',
].join('\n');

const PAGE_USING_DEPTH2_ESCAPER = [
  'import { detailScript } from \'./json-wrap\';',
  'app.get(\'/x\', (req, res) => {',
  '  const id = req.query.id;',
  '  const el = (',
  '    <script',
  '      nonce="n"',
  '      dangerouslySetInnerHTML={{ __html: detailScript(id) }}',
  '    />',
  '  );',
  '});',
  '',
].join('\n');

const UNRELATED_BAD = [
  'function g(req) {',
  '  const cmd = req.body.cmd;',
  '  eval(cmd);',
  '}',
  'module.exports = { g };',
  '',
].join('\n');

describe('CrossFileTaintModule incremental neighborhood scoping', () => {
  it('skips unrelated files when _incrementalContext.changedFilesAbs is set', async () => {
    await withTempRepo({
      'src/clean.js': 'const x = 1;\nmodule.exports = { x };\n',
      'src/unrelated-a.js': 'const a = 2;\nmodule.exports = { a };\n',
      'src/unrelated-b.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['src/clean.js']);
      const sum = summaryCheck(res);
      assert.ok(sum, 'expected cross-file-taint:summary');
      assert.strictEqual(sum.fileCount, 1, `expected only 1 file scanned, got ${sum.fileCount} (${sum.message})`);
      assert.strictEqual(sinkChecks(res).length, 0, 'must not emit findings for unrelated files');
    });
  });

  it('catches same-file taint in a changed file while skipping unrelated files (Phase 2a)', async () => {
    await withTempRepo({
      'src/changed.js': 'function h(req) {\n  const code = req.body.code;\n  eval(code);\n}\nmodule.exports = { h };\n',
      'src/unrelated.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['src/changed.js']);
      const sum = summaryCheck(res);
      assert.strictEqual(sum.fileCount, 1);
      const sinks = sinkChecks(res);
      assert.strictEqual(sinks.length, 1);
      assert.strictEqual(sinks[0].file, 'src/changed.js');
    });
  });

  it('catches cross-file tainted export when importer is changed (Phase 2b forward)', async () => {
    await withTempRepo({
      'src/source.js': TAINT_EXPORTER,
      'src/sink.js': TAINT_IMPORTER_SINK,
      'src/unrelated.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['src/sink.js']);
      const sum = summaryCheck(res);
      assert.strictEqual(sum.fileCount, 2, `expected sink + source (2), got ${sum.fileCount}`);
      const sinks = sinkChecks(res);
      assert.ok(sinks.some((c) => c.name.startsWith('cross-file-taint:sink:eval:src/sink.js:')));
      assert.ok(!sinks.some((c) => c.file === 'src/unrelated.js'));
    });
  });

  it('catches cross-file tainted export when exporter is changed (Phase 2b reverse)', async () => {
    await withTempRepo({
      'src/source.js': TAINT_EXPORTER,
      'src/sink.js': TAINT_IMPORTER_SINK,
      'src/unrelated.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['src/source.js']);
      const sum = summaryCheck(res);
      assert.strictEqual(sum.fileCount, 2, `expected source + sink (2), got ${sum.fileCount}`);
      const sinks = sinkChecks(res);
      assert.ok(sinks.some((c) => c.name.startsWith('cross-file-taint:sink:eval:src/sink.js:')));
      assert.ok(!sinks.some((c) => c.file === 'src/unrelated.js'));
    });
  });

  it('catches cross-file call-site taint when caller is changed (Phase 2c forward)', async () => {
    await withTempRepo({
      'src/db.js': DB_HELPER,
      'src/route.js': ROUTE_CALLER,
      'src/unrelated.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['src/route.js']);
      const sum = summaryCheck(res);
      assert.strictEqual(sum.fileCount, 2, `expected route + db (2), got ${sum.fileCount}`);
      const sinks = sinkChecks(res);
      assert.ok(sinks.some((c) => c.name.startsWith('cross-file-taint:sink:sql-query:src/db.js:')));
      assert.ok(!sinks.some((c) => c.file === 'src/unrelated.js'));
    });
  });

  it('catches cross-file call-site taint when callee helper is changed (Phase 2c reverse)', async () => {
    await withTempRepo({
      'src/db.js': DB_HELPER,
      'src/route.js': ROUTE_CALLER,
      'src/unrelated.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['src/db.js']);
      const sum = summaryCheck(res);
      assert.strictEqual(sum.fileCount, 2, `expected db + route (2), got ${sum.fileCount}`);
      const sinks = sinkChecks(res);
      assert.ok(sinks.some((c) => c.name.startsWith('cross-file-taint:sink:sql-query:src/db.js:')));
      assert.ok(!sinks.some((c) => c.file === 'src/unrelated.js'));
    });
  });

  it('resolves depth-2 imported DOM escape helpers even when only the page file is changed', async () => {
    await withTempRepo({
      'src/json-core.ts': JSON_CORE_ESCAPER,
      'src/json-wrap.ts': JSON_WRAP_ESCAPER,
      'src/page.tsx': PAGE_USING_DEPTH2_ESCAPER,
      'src/unrelated.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['src/page.tsx']);
      const sum = summaryCheck(res);
      assert.strictEqual(sum.fileCount, 2, `expected page + json-wrap (2), got ${sum.fileCount}`);
      assert.strictEqual(sinkChecks(res).length, 0, 'depth-2 script escaper must still clear DOM sink');
    });
  });

  it('still fires when a depth-2 imported helper does not actually escape for the sink context', async () => {
    await withTempRepo({
      'src/json-core.ts': 'export function jsonCore(value: unknown): string { return JSON.stringify(value); }\n',
      'src/json-wrap.ts': JSON_WRAP_ESCAPER,
      'src/page.tsx': PAGE_USING_DEPTH2_ESCAPER,
      'src/unrelated.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['src/page.tsx']);
      const sum = summaryCheck(res);
      assert.strictEqual(sum.fileCount, 2);
      assert.ok(sinkChecks(res).some((c) => c.file === 'src/page.tsx'), 'un-escaped depth-2 helper must fire');
    });
  });

  it('scans zero JS files when only non-JS files are in changedFilesAbs', async () => {
    await withTempRepo({
      'README.md': '# Hello\n',
      'src/app.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, ['README.md']);
      const sum = summaryCheck(res);
      assert.ok(sum);
      assert.strictEqual(sum.fileCount, 0);
      assert.strictEqual(sinkChecks(res).length, 0);
    });
  });

  it('preserves full-tree scan when _incrementalContext is absent', async () => {
    await withTempRepo({
      'src/clean.js': 'module.exports = { ok: true };\n',
      'src/bad.js': UNRELATED_BAD,
    }, async (dir) => {
      const res = await runModule(dir, null);
      const sum = summaryCheck(res);
      assert.strictEqual(sum.fileCount, 2);
      assert.strictEqual(sinkChecks(res).length, 1);
    });
  });
});
