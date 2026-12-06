'use strict';

// Control-pair tests for GT-F.311 / KI 254: affected-only real-world precision
// corpus selection with three-state honesty (unaffected repos are NOT_CHECKED,
// never counted as PASSED).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const {
  REPO_ECOSYSTEMS,
  resolveModuleId,
  classifyChangedFile,
  selectAffectedRepos,
  parseChangedFilesArg,
} = require('../scripts/lib/precision-affected');
const { MANIFEST } = require('../scripts/real-world-precision');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'real-world-precision.js');
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const runCli = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 });

describe('GT-F.311 Control 1 — language-scoped module narrows corpus and marks others NOT_CHECKED', () => {
  it('every repo in real-world.json has a defined ecosystem entry', () => {
    for (const r of manifest.repos) {
      assert.ok(Array.isArray(REPO_ECOSYSTEMS[r.name]) && REPO_ECOSYSTEMS[r.name].length > 0, `missing ecosystem for ${r.name}`);
    }
  });

  it('src/modules/go.js and src/modules/go-lang.js select ONLY gin and mark 19 others NOT_CHECKED', () => {
    for (const file of ['src/modules/go.js', 'src/modules/go-lang.js']) {
      assert.equal(resolveModuleId(file), 'go');
      const plan = selectAffectedRepos(manifest, [file]);
      assert.equal(plan.classification, 'module_scoped');
      assert.equal(plan.verdict, 'RUN_REQUIRED');
      assert.deepEqual(plan.modules, ['go']);
      assert.deepEqual(plan.selected.map((s) => s.name), ['gin']);
      assert.equal(plan.skipped.length, manifest.repos.length - 1);
      for (const s of plan.skipped) {
        assert.equal(s.status, 'NOT_CHECKED');
        assert.notEqual(s.status, 'PASSED');
        assert.match(s.reason, /^unaffected by changed files:/);
      }
    }
  });

  it('src/modules/python.js selects ONLY flask and django; rust/java/php/ruby match their single repo', () => {
    const py = selectAffectedRepos(manifest, ['src/modules/python.js']);
    assert.deepEqual(py.selected.map((s) => s.name), ['flask', 'django']);
    assert.equal(py.skipped.length, manifest.repos.length - 2);
    assert.ok(py.skipped.every((s) => s.status === 'NOT_CHECKED' && s.reason.length > 0));

    assert.deepEqual(selectAffectedRepos(manifest, ['src/modules/rust-lang.js']).selected.map((s) => s.name), ['axum']);
    assert.deepEqual(selectAffectedRepos(manifest, ['src/modules/java.js']).selected.map((s) => s.name), ['spring-petclinic']);
    assert.deepEqual(selectAffectedRepos(manifest, ['src/modules/php.js']).selected.map((s) => s.name), ['laravel']);
    assert.deepEqual(selectAffectedRepos(manifest, ['src/modules/ruby.js']).selected.map((s) => s.name), ['rails']);
  });

  it('module with 0 matching corpus repos (terraform / wordpress) yields NOT_CHECKED, never PASSED', () => {
    for (const file of ['src/modules/terraform.js', 'src/modules/wp-exposed-files.js', 'src/modules/wordpress.js']) {
      const plan = selectAffectedRepos(manifest, [file]);
      assert.equal(plan.classification, 'module_scoped');
      assert.equal(plan.verdict, 'NOT_CHECKED');
      assert.equal(plan.selected.length, 0);
      assert.equal(plan.skipped.length, manifest.repos.length);
      assert.ok(plan.skipped.every((s) => s.status === 'NOT_CHECKED'));
    }
  });

  it('negative control: cross-language module (secrets / code-quality) selects ALL repos with 0 skipped', () => {
    for (const file of ['src/modules/secrets.js', 'src/modules/code-quality.js']) {
      const plan = selectAffectedRepos(manifest, [file]);
      assert.equal(plan.classification, 'module_scoped');
      assert.equal(plan.selected.length, manifest.repos.length);
      assert.equal(plan.skipped.length, 0);
    }
  });
});

describe('GT-F.311 Control 2 — core engine or corpus config change forces FULL corpus', () => {
  const fullTriggers = [
    'src/core/runner.js',
    'src/core/cfg-taint.js',
    'src/core/parse-index.js',
    'src/core/rule-standing.js',
    'src/core/registry.js',
    'src/core/source-strip.js',
    'src/modules/base-module.js',
    'reliability-corpus/real-world.json',
    'scripts/real-world-precision.js',
  ];

  it('every core/config trigger selects ALL corpus repos with 0 skipped', () => {
    for (const file of fullTriggers) {
      const cls = classifyChangedFile(file);
      assert.equal(cls.category, 'full_corpus_required', file);
      const plan = selectAffectedRepos(manifest, [file]);
      assert.equal(plan.classification, 'full_corpus_required', file);
      assert.equal(plan.verdict, 'RUN_REQUIRED', file);
      assert.match(plan.reason, /core engine or corpus config changed/);
      assert.equal(plan.selected.length, manifest.repos.length, file);
      assert.equal(plan.skipped.length, 0, file);
    }
  });

  it('mixed change (language module + core engine) escalates to full_corpus_required', () => {
    const plan = selectAffectedRepos(manifest, ['src/modules/go-lang.js', 'src/core/cfg-taint.js']);
    assert.equal(plan.classification, 'full_corpus_required');
    assert.equal(plan.selected.length, manifest.repos.length);
    assert.equal(plan.skipped.length, 0);
  });
});

describe('GT-F.311 Control 3 — non-engine changes emit honest NOT_CHECKED (never PASSED)', () => {
  it('docs/website/test-only changes select 0 repos with explicit NOT_CHECKED status', () => {
    for (const file of ['docs/README.md', 'website/app/page.tsx', 'tests/gt-f311-precision-corpus-affected.test.js']) {
      const plan = selectAffectedRepos(manifest, [file]);
      assert.equal(plan.classification, 'non_engine', file);
      assert.equal(plan.verdict, 'NOT_CHECKED', file);
      assert.match(plan.reason, /unaffected: no engine modules changed/);
      assert.equal(plan.selected.length, 0);
      assert.equal(plan.skipped.length, manifest.repos.length);
      assert.ok(plan.skipped.every((s) => s.status === 'NOT_CHECKED' && s.reason.includes(file)));
    }
  });

  it('CLI --affected on docs/README.md (non-dry-run) prints NOT CHECKED, never PASSED, and writes honest JSON', () => {
    const outPath = path.join(makeTempDir('gt-f311-'), 'affected.json');
    const r = runCli(['--affected', '--changed-files', 'docs/README.md', '--write-json', outPath]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /REAL-WORLD PRECISION GATE: NOT CHECKED \(unaffected: no engine modules changed\)/);
    assert.doesNotMatch(r.stdout, /GATE: PASSED/);
    const json = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(json.verdict, 'NOT_CHECKED');
    assert.equal(json.classification, 'non_engine');
    assert.deepEqual(json.repos, []);
    assert.equal(json.skipped.length, manifest.repos.length);
    assert.ok(json.skipped.every((s) => s.status === 'NOT_CHECKED'));
  });
});

describe('GT-F.311 Control 4 — CLI --affected --dry-run / --list-selected and guardrails', () => {
  it('--affected --changed-files src/modules/go.js --list-selected prints deterministic JSON plan', () => {
    const r = runCli(['--affected', '--changed-files', 'src/modules/go.js', '--list-selected']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const plan = JSON.parse(r.stdout);
    assert.equal(plan.classification, 'module_scoped');
    assert.deepEqual(plan.selected.map((s) => s.name), ['gin']);
    assert.equal(plan.skipped.length, manifest.repos.length - 1);
    assert.ok(plan.skipped.every((s) => s.status === 'NOT_CHECKED' && s.reason.length > 0));
  });

  it('--affected --changed-files src/modules/python.js --dry-run prints deterministic text plan', () => {
    const r = runCli(['--affected', '--changed-files', 'src/modules/python.js', '--dry-run']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Affected corpus plan \(module_scoped\): 2 selected, 18 NOT_CHECKED/);
    assert.match(r.stdout, /- flask:/);
    assert.match(r.stdout, /- django:/);
    assert.match(r.stdout, /- express \[NOT_CHECKED\]:/);
  });

  it('--changed-files accepts a file list on disk and CSV strings', () => {
    const listFile = path.join(makeTempDir('gt-f311-list-'), 'changed.txt');
    fs.writeFileSync(listFile, 'src/modules/go-lang.js\nsrc/modules/python.js\n');
    assert.deepEqual(parseChangedFilesArg(listFile), ['src/modules/go-lang.js', 'src/modules/python.js']);
    const r = runCli(['--affected', '--changed-files', listFile, '--list-selected']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const plan = JSON.parse(r.stdout);
    assert.deepEqual(plan.selected.map((s) => s.name), ['flask', 'django', 'gin']);
  });

  it('without --affected, --list-selected preserves 100% full-corpus selection', () => {
    const r = runCli(['--list-selected']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const plan = JSON.parse(r.stdout);
    assert.equal(plan.mode, 'full');
    assert.equal(plan.selected.length, manifest.repos.length);
    assert.equal(plan.skipped.length, 0);
  });

  it('refuses invalid flag combinations and unsafe/unknown --base-ref before any clone (exit 2)', () => {
    const cases = [
      [['--affected', '--ratchet'], /--ratchet needs the whole corpus/],
      [['--affected', '--repo', 'express'], /--affected cannot be combined with --repo/],
      [['--affected', '--shard', '1/3'], /--affected cannot be combined with --shard/],
      [['--changed-files', 'docs/README.md'], /require --affected/],
      [['--affected', '--base-ref', '--output=/tmp/x'], /unsafe --base-ref/],
      [['--affected', '--base-ref', 'nonexistent-ref-gt-f311'], /could not be resolved/],
    ];
    for (const [args, re] of cases) {
      const r = runCli(args);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout + r.stderr}`);
      assert.match(r.stderr, re, args.join(' '));
      assert.doesNotMatch(r.stdout, /--- /);
    }
  });
});
