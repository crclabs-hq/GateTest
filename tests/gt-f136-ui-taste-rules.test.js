'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  UI_TASTE_RULES,
  checkUiSource,
  checkUiFile,
  checkUiDirectory,
} = require('../src/core/ui-taste-rules');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'ops', 'ui-taste-check.js');

const ruleIds = (res) => res.findings.map((f) => f.ruleId);

function runCli(args) {
  const proc = spawnSync(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000 });
  return { exitCode: proc.status, stdout: proc.stdout, stderr: proc.stderr, json: JSON.parse(proc.stdout) };
}

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f136-taste-'));
  try {
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content, 'utf8');
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('GT-F.136 UI taste-rules checker', () => {
  it('exports all 5 craft rule descriptors', () => {
    assert.deepEqual(UI_TASTE_RULES.map((r) => r.id), [
      'ui-taste:no-transition-all',
      'ui-taste:motion-over-300ms',
      'ui-taste:focus-outline-removed',
      'ui-taste:missing-reduced-motion',
      'ui-taste:unscoped-hover',
    ]);
  });

  it('enforces three-state honesty on empty, non-string, and unreadable inputs', () => {
    for (const bad of ['', '   \n\t  ']) {
      const r = checkUiSource(bad, { filePath: 'Empty.tsx' });
      assert.equal(r.status, 'not_checked');
      assert.equal(r.checked, false);
      assert.equal(r.reason, 'empty_source');
    }
    assert.equal(checkUiSource(null).reason, 'source_not_string');
    const missing = checkUiFile(path.join(os.tmpdir(), 'gt-f136-does-not-exist.css'));
    assert.equal(missing.status, 'not_checked');
    assert.equal(missing.checked, false);
    assert.equal(missing.reason, 'ENOENT');
    withTempDir({}, (emptyDir) => {
      const r = checkUiDirectory(emptyDir);
      assert.equal(r.status, 'not_checked');
      assert.equal(r.checked, false);
      assert.equal(r.reason, 'no_ui_files_found');
    });
  });

  it('control pair: ui-taste:no-transition-all', () => {
    const badTsx = checkUiSource('<button className="transition-all duration-200">Go</button>', { filePath: 'A.tsx' });
    assert.equal(badTsx.status, 'blocked');
    assert.ok(ruleIds(badTsx).includes('ui-taste:no-transition-all'));
    const badCss = checkUiSource('.btn { transition: all 180ms ease; }\n@media (prefers-reduced-motion: reduce) { .btn { transition: none; } }', { filePath: 'a.css' });
    assert.deepEqual(ruleIds(badCss), ['ui-taste:no-transition-all']);
    const goodTsx = checkUiSource('<button className="transition-opacity duration-200">Go</button>', { filePath: 'A.tsx' });
    assert.equal(goodTsx.status, 'passed');
    assert.equal(goodTsx.findings.length, 0);
  });

  it('control pair: ui-taste:motion-over-300ms (duration > 300ms and layout props)', () => {
    for (const cls of ['duration-500', 'duration-700', 'duration-1000']) {
      const r = checkUiSource(`<div className="transition-opacity ${cls}" />`, { filePath: 'M.tsx' });
      assert.ok(ruleIds(r).includes('ui-taste:motion-over-300ms'), `expected ${cls} to fire`);
    }
    const badCssDur = checkUiSource('.card { transition: opacity 450ms ease; animation: fade 0.5s; }\n@media (prefers-reduced-motion: reduce) { .card { transition: none; animation: none; } }', { filePath: 'm.css' });
    assert.equal(ruleIds(badCssDur).filter((id) => id === 'ui-taste:motion-over-300ms').length, 2);
    const badLayout = checkUiSource('.box { transition: width 200ms ease; }\n@keyframes grow { to { height: 200px; } }\n@media (prefers-reduced-motion: reduce) { .box { transition: none; } }', { filePath: 'm.css' });
    assert.equal(ruleIds(badLayout).filter((id) => id === 'ui-taste:motion-over-300ms').length, 2);
    const goodCss = checkUiSource('.box { width: 100%; height: 48px; transition: transform 200ms ease, opacity 300ms ease; }\n@media (prefers-reduced-motion: reduce) { .box { transition: none; } }', { filePath: 'm.css' });
    assert.equal(goodCss.status, 'passed');
    assert.equal(goodCss.findings.length, 0);
  });

  it('control pair: ui-taste:focus-outline-removed', () => {
    const badTsx = checkUiSource('<button className="px-3 py-2 outline-none">Save</button>', { filePath: 'F.tsx' });
    assert.deepEqual(ruleIds(badTsx), ['ui-taste:focus-outline-removed']);
    const badCss = checkUiSource('.btn:focus { outline: none; }', { filePath: 'f.css' });
    assert.deepEqual(ruleIds(badCss), ['ui-taste:focus-outline-removed']);
    const badFv = checkUiSource('.btn:focus-visible { outline: 0; }', { filePath: 'f.css' });
    assert.deepEqual(ruleIds(badFv), ['ui-taste:focus-outline-removed']);
    const goodTsx = checkUiSource('<button className="outline-none focus-visible:ring-2 focus-visible:ring-sky-400">Save</button>', { filePath: 'F.tsx' });
    assert.equal(goodTsx.status, 'passed');
    const goodCss = checkUiSource('.btn:focus { outline: none; }\n.btn:focus-visible { outline: 2px solid var(--sky); outline-offset: 2px; }', { filePath: 'f.css' });
    assert.equal(goodCss.status, 'passed');
  });

  it('control pair: ui-taste:missing-reduced-motion', () => {
    const badCss = checkUiSource('@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }', { filePath: 'r.css' });
    assert.deepEqual(ruleIds(badCss), ['ui-taste:missing-reduced-motion']);
    const badTsx = checkUiSource('<span className="animate-pulse" />', { filePath: 'R.tsx' });
    assert.deepEqual(ruleIds(badTsx), ['ui-taste:missing-reduced-motion']);
    const goodCss = checkUiSource('@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }\n@media (prefers-reduced-motion: reduce) { .fade { animation: none; } }', { filePath: 'r.css' });
    assert.equal(goodCss.status, 'passed');
    const goodTsx = checkUiSource('<span className="animate-spin motion-reduce:animate-none" />', { filePath: 'R.tsx' });
    assert.equal(goodTsx.status, 'passed');
    const goodSafe = checkUiSource('<span className="motion-safe:animate-spin" />', { filePath: 'R.tsx' });
    assert.equal(goodSafe.status, 'passed');
  });

  it('control pair: ui-taste:unscoped-hover', () => {
    const badCss = checkUiSource('.card:hover { transform: translateY(-4px); }', { filePath: 'h.css' });
    assert.deepEqual(ruleIds(badCss), ['ui-taste:unscoped-hover']);
    const badMedia = checkUiSource('@media (min-width: 640px) { .card:hover { opacity: 0.9; } }', { filePath: 'h.css' });
    assert.deepEqual(ruleIds(badMedia), ['ui-taste:unscoped-hover']);
    const goodCss = checkUiSource('@media (hover: hover) { .card:hover { transform: translateY(-4px); } }', { filePath: 'h.css' });
    assert.equal(goodCss.status, 'passed');
    const goodTsx = checkUiSource('<button className="hover:opacity-90 transition-opacity duration-200 focus-visible:ring-2 motion-reduce:transition-none">OK</button>', { filePath: 'H.tsx' });
    assert.equal(goodTsx.status, 'passed');
  });

  it('CLI smoke test on temp clean/sloppy dirs, missing target, and real website/app/components', () => {
    const cleanTsx = 'export function Clean() { return <button className="hover:opacity-90 transition-opacity duration-200 focus-visible:ring-2 motion-reduce:transition-none">OK</button>; }\n';
    const sloppyTsx = 'export function Sloppy() { return <button className="transition-all duration-700 outline-none animate-pulse">Bad</button>; }\n';
    const sloppyCss = '.card:hover { opacity: 0.8; }\n.box { transition: width 450ms; }\n';
    withTempDir({ 'Clean.tsx': cleanTsx }, (cleanDir) => {
      const res = runCli(['--json', cleanDir]);
      assert.equal(res.exitCode, 0);
      assert.equal(res.json.status, 'passed');
      assert.equal(res.json.summary.totalFindings, 0);
    });
    withTempDir({ 'Clean.tsx': cleanTsx, 'Sloppy.tsx': sloppyTsx, 'sloppy.css': sloppyCss }, (mixedDir) => {
      const res = runCli(['--json', mixedDir]);
      assert.equal(res.exitCode, 1);
      assert.equal(res.json.status, 'blocked');
      assert.equal(res.json.summary.passed, 1);
      assert.equal(res.json.summary.blocked, 2);
      for (const rule of UI_TASTE_RULES) assert.ok(res.json.summary.byRule[rule.id] >= 1, `missing ${rule.id}`);
    });
    const missing = runCli(['--json', 'does-not-exist-gt-f136']);
    assert.equal(missing.exitCode, 2);
    assert.equal(missing.json.status, 'not_checked');
    assert.equal(missing.json.checked, false);
    const real = runCli(['--json', 'website/app/components']);
    assert.equal(real.json.checked, true);
    assert.ok(real.json.summary.filesScanned > 20);
    assert.ok(real.json.summary.totalFindings > 0);
    for (const rule of UI_TASTE_RULES) assert.equal(typeof real.json.summary.byRule[rule.id], 'number');
  });
});
