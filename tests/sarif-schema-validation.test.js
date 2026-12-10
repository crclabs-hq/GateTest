'use strict';
// GT-S.31: emitted SARIF is validated against the official OASIS SARIF 2.1.0
// schema (vendored at tests/fixtures/sarif/sarif-schema-2.1.0.json, errata01).
// ajv is resolved from the existing dev tree (eslint's dependency); when it is
// absent the validating tests report NOT CHECKED via skip, never a pass.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { SarifReporter } = require('../src/reporters/sarif-reporter');

const ROOT = path.resolve(__dirname, '..');
let validate = null;
let notChecked = null;
try {
  const Ajv = require('ajv');
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sarif', 'sarif-schema-2.1.0.json'), 'utf8'));
  // The OASIS file is JSON Schema draft-04 (`id`, draft-04 $schema); Ajv 8
  // speaks 2019/2020, so strip the two draft-04 identity keys. The schema uses
  // no draft-04-only keywords (no boolean exclusiveMinimum).
  delete schema.$schema;
  delete schema.id;
  validate = new Ajv({ strict: false, allErrors: true }).compile(schema);
} catch (err) {
  notChecked = `NOT CHECKED: schema validator unavailable (${err.message})`;
}
const opts = notChecked ? { skip: notChecked } : {};

function errorsOf(doc) {
  return validate(doc) ? [] : validate.errors.map((e) => `${e.instancePath} ${e.message}`);
}

function reporter() {
  return new SarifReporter({ on() {} }, { projectRoot: ROOT });
}

const CHECKS = [
  { name: 'a:src/[id].tsx:3', passed: false, severity: 'error', message: 'err', file: 'src/[id].tsx', line: 3 },
  { name: 'b:no-file', passed: false, severity: 'warning', message: 'repo-wide warning' },
  { name: 'c:src/a (b).js:9', passed: false, severity: 'warning', message: 'w', file: 'src\\a (b).js', line: 9 },
  { name: 'd:x', passed: false, severity: 'error', message: 'overridden', file: 'src/z.js', line: 2,
    overriddenBy: { id: 'x', reason: 'accepted', by: 'qa', until: '2099-01-01' } },
  { name: 'e:ok', passed: true },
];

describe('SARIF 2.1.0 schema validation (GT-S.31)', () => {
  it('synthetic findings (encoded paths, file-less, suppressed) validate', opts, () => {
    const doc = reporter()._buildSarif({ results: [{ module: 'hardcodedUrl', checks: CHECKS }], summary: { duration: 1 } });
    assert.ok(doc.runs[0].results.length >= 3, 'fixture must actually produce results');
    assert.deepStrictEqual(errorsOf(doc), []);
  });

  it('empty results validate too', opts, () => {
    const doc = reporter()._buildSarif({ results: [], summary: { duration: 0 } });
    assert.deepStrictEqual(errorsOf(doc), []);
  });

  it('CONTROL: a broken document is rejected (the validator can fail)', opts, () => {
    const doc = reporter()._buildSarif({ results: [{ module: 'hardcodedUrl', checks: CHECKS }], summary: { duration: 1 } });
    assert.ok(errorsOf({ ...doc, version: '2.0.0' }).length > 0, 'wrong version must fail');
    const bad = JSON.parse(JSON.stringify(doc));
    bad.runs[0].results[0].level = 'catastrophic';
    assert.ok(errorsOf(bad).length > 0, 'invalid level must fail');
    assert.ok(errorsOf({ version: '2.1.0' }).length > 0, 'missing runs must fail');
  });

  it('a real CLI run emits a schema-valid .sarif file', opts, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sarif-'));
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
      fs.writeFileSync(path.join(dir, 'a.js'), 'const k = "AKIAIOSFODNN7EXAMPLE";\neval(process.argv[2]);\n');
      const out = path.join(dir, 'out');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), '--suite', 'quick', '--sarif',
        '--project', dir, '--report-dir', out], { encoding: 'utf8', timeout: 90000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
      const file = path.join(out, 'gatetest-results.sarif');
      assert.ok(fs.existsSync(file), `SARIF not written (exit ${r.status}): ${(r.stderr || '').slice(0, 300)}`);
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(errorsOf(doc), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
