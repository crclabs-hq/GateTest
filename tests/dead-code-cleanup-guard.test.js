'use strict';
/**
 * Permanent regression guard for GT-F.23, GT-F.24, and GT-F.46 (owner
 * decisions D-V, D-W, and D-Z, 2026-12-05):
 *   - GT-F.23 (D-V): dead `website/app/lib/try-fix.js` stays deleted with zero
 *     production imports.
 *   - GT-F.24 (D-W): dead `fetchPriorArt` facade stays absent from
 *     `website/app/lib/cross-repo-lookup.js`, while its live peer export
 *     `summariseSimilarScans` (used by `/api/dashboard/intelligence`) stays live.
 *   - GT-F.46 (D-Z): orphaned `website/app/preview/` directory stays deleted
 *     with zero imports into `preview/_components` or `preview/_lib`, while the
 *     two live components relocated out of it (`Runs` and `Icons`) stay exported
 *     under `website/app/components/v2/`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.(?:[cm]?js|[jt]sx?)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('GT-F.23 (D-V): dead website/app/lib/try-fix.js stays deleted', () => {
  it('website/app/lib/try-fix.js does not exist', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'website', 'app', 'lib', 'try-fix.js')), false);
  });

  it('zero production source files import or require try-fix', () => {
    const importRe = /(?:require\s*\(\s*|from\s+|import\s*\(\s*)['"][^'"]*try-fix(?:\.js)?['"]/;
    const offenders = [];
    for (const dir of ['src', 'website/app', 'scripts']) {
      for (const file of walkFiles(path.join(ROOT, dir))) {
        const src = fs.readFileSync(file, 'utf8');
        if (importRe.test(src)) offenders.push(path.relative(ROOT, file));
      }
    }
    assert.deepEqual(offenders, []);
    // Control: the pattern catches a real import.
    assert.ok(importRe.test("const { tryFix } = require('../website/app/lib/try-fix');"));
  });
});

describe('GT-F.24 (D-W): dead fetchPriorArt facade stays absent from cross-repo-lookup.js', () => {
  const lookupPath = path.join(ROOT, 'website', 'app', 'lib', 'cross-repo-lookup.js');
  const lookup = require(lookupPath);

  it('fetchPriorArt is neither exported nor defined in cross-repo-lookup.js', () => {
    assert.equal('fetchPriorArt' in lookup, false);
    assert.equal(lookup.fetchPriorArt, undefined);
    const src = fs.readFileSync(lookupPath, 'utf8');
    assert.doesNotMatch(src, /\bfetchPriorArt\b/);
  });

  it('control: live summariseSimilarScans export remains present and callable', () => {
    assert.equal(typeof lookup.summariseSimilarScans, 'function');
    assert.equal(lookup.summariseSimilarScans([]), null);
  });
});

describe('GT-F.46 (D-Z): orphaned website/app/preview directory stays deleted', () => {
  it('website/app/preview does not exist', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'website', 'app', 'preview')), false);
  });

  it('zero files under website/app import from preview/_components or preview/_lib', () => {
    const previewImportRe = /(?:from\s+|require\s*\(\s*|import\s*\(\s*)['"][^'"]*preview\/(?:_components|_lib)[^'"]*['"]/;
    const offenders = [];
    for (const file of walkFiles(path.join(ROOT, 'website', 'app'))) {
      const src = fs.readFileSync(file, 'utf8');
      if (previewImportRe.test(src)) offenders.push(path.relative(ROOT, file));
    }
    assert.deepEqual(offenders, []);
    // Control: the pattern catches a real preview import.
    assert.ok(previewImportRe.test('import { Runs } from "./preview/_components/Runs";'));
    assert.ok(previewImportRe.test('import { I } from "../preview/_lib/icons";'));
  });

  it('control: live relocated Runs and v2 Icons stay present and exported', () => {
    const runsPath = path.join(ROOT, 'website', 'app', 'components', 'v2', 'Runs.tsx');
    const iconsPath = path.join(ROOT, 'website', 'app', 'components', 'v2', 'Icons.tsx');
    assert.equal(fs.existsSync(runsPath), true);
    assert.equal(fs.existsSync(iconsPath), true);
    const runsSrc = fs.readFileSync(runsPath, 'utf8');
    const iconsSrc = fs.readFileSync(iconsPath, 'utf8');
    assert.match(runsSrc, /export function Runs\(/);
    assert.match(iconsSrc, /export function IconLock\(/);
    assert.match(iconsSrc, /export function IconShield\(/);
    assert.match(iconsSrc, /export function IconEye\(/);
  });
});

describe('GT-4.3 / GT-S.0: retired schema.sql, orphaned website/tests/db.test.js, and dead uncalled libs stay deleted', () => {
  const RETIRED_FILES = [
    'website/app/lib/schema.sql',
    'website/tests/db.test.js',
    'website/app/lib/chaos-test-generator.js',
    'website/app/lib/coverage-backfill-generator.js',
    'website/app/lib/dependency-upgrade-patcher.js',
    'website/app/lib/diagnosis-enricher.js',
    'website/app/lib/drift-alert-template.js',
    'website/app/lib/mutation-driven-test-strengthener.js',
    'website/app/lib/pentest/probe-engine.js',
    'website/app/lib/pentest/retest-detector.js',
    'website/app/lib/perf-benchmark-generator.js',
    'website/app/lib/property-test-generator.js',
    'website/app/lib/refactor-detector.js',
    'website/app/lib/refactor-executor.js',
    'website/app/lib/refactor-planner.js',
    'website/app/lib/security-policy-applier.js',
    'website/app/lib/sql-statements.js',
  ];

  it('none of the retired website files exist on disk', () => {
    const present = RETIRED_FILES.filter((rel) => fs.existsSync(path.join(ROOT, rel)));
    assert.deepEqual(present, []);
  });

  it('zero production source files import or require any retired dead lib', () => {
    const retiredLibRe = /(?:require\s*\(\s*|from\s+|import\s*\(\s*)['"][^'"]*(?:chaos-test-generator|coverage-backfill-generator|dependency-upgrade-patcher|diagnosis-enricher|drift-alert-template|mutation-driven-test-strengthener|(?:pentest\/)?(?:probe-engine|retest-detector)|perf-benchmark-generator|property-test-generator|refactor-detector|refactor-executor|refactor-planner|security-policy-applier|sql-statements)(?:\.js)?['"]/;
    const offenders = [];
    for (const dir of ['src', 'website/app', 'scripts']) {
      for (const file of walkFiles(path.join(ROOT, dir))) {
        const src = fs.readFileSync(file, 'utf8');
        if (retiredLibRe.test(src)) offenders.push(path.relative(ROOT, file));
      }
    }
    assert.deepEqual(offenders, []);
    // Control: the detector catches a real require/import of a retired lib (including sibling imports inside pentest/).
    assert.ok(retiredLibRe.test("const { stripFences } = require('./property-test-generator');"));
    assert.ok(retiredLibRe.test("const { splitStatements } = require('./sql-statements');"));
    assert.ok(retiredLibRe.test("const { renderDriftAlert } = require('./drift-alert-template.js');"));
    assert.ok(retiredLibRe.test("const { runProbes } = require('./pentest/probe-engine');"));
    assert.ok(retiredLibRe.test("const { runProbes } = require('./probe-engine');"));
    assert.ok(retiredLibRe.test("import { computeRetestDelta } from './retest-detector';"));
    assert.equal(retiredLibRe.test("const { getDb } = require('./db');"), false);
    assert.equal(retiredLibRe.test("const { renderRetestReport } = require('./report');"), false);
  });

  it('control: canonical baseline migration 0001_baseline.sql and schema-claimed fix-registry-store remain present', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'website', 'migrations', 'schema', '0001_baseline.sql')), true);
    assert.equal(fs.existsSync(path.join(ROOT, 'website', 'app', 'lib', 'fix-registry-store.js')), true);
  });
});
