'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { UI_TASTE_RULES, checkUiSource, checkUiFile, checkUiDirectory } = require('../src/core/ui-taste-rules');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'ops', 'ui-taste-check.js');
const ruleIds = (res) => res.findings.map((f) => f.ruleId);
const runCli = (args) => { const p = spawnSync(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000 }); return { exitCode: p.status, stdout: p.stdout, stderr: p.stderr, json: JSON.parse(p.stdout) }; };

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f136-taste-'));
  try { for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content, 'utf8'); return fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('GT-F.136 UI taste-rules checker', () => {
  it('exports all 5 craft rule descriptors', () => {
    assert.deepEqual(UI_TASTE_RULES.map((r) => r.id), ['ui-taste:no-transition-all', 'ui-taste:motion-over-300ms', 'ui-taste:focus-outline-removed', 'ui-taste:missing-reduced-motion', 'ui-taste:unscoped-hover']);
  });
  it('enforces three-state honesty on empty, non-string, and unreadable inputs', () => {
    for (const bad of ['', '   \n\t  ']) { const r = checkUiSource(bad, { filePath: 'Empty.tsx' }); assert.equal(r.status, 'not_checked'); assert.equal(r.checked, false); assert.equal(r.reason, 'empty_source'); }
    assert.equal(checkUiSource(null).reason, 'source_not_string');
    const missing = checkUiFile(path.join(os.tmpdir(), 'gt-f136-does-not-exist.css'));
    assert.equal(missing.status, 'not_checked'); assert.equal(missing.checked, false); assert.equal(missing.reason, 'ENOENT');
    withTempDir({}, (d) => { const r = checkUiDirectory(d); assert.equal(r.status, 'not_checked'); assert.equal(r.checked, false); assert.equal(r.reason, 'no_ui_files_found'); });
  });
  it('control pair: ui-taste:no-transition-all', () => {
    const badTsx = checkUiSource('<button className="transition-all duration-200">Go</button>', { filePath: 'A.tsx' });
    assert.equal(badTsx.status, 'blocked'); assert.ok(ruleIds(badTsx).includes('ui-taste:no-transition-all'));
    assert.deepEqual(ruleIds(checkUiSource('.btn { transition: all 180ms ease; }\n@media (prefers-reduced-motion: reduce) { .btn { transition: none; } }', { filePath: 'a.css' })), ['ui-taste:no-transition-all']);
    const good = checkUiSource('<button className="transition-opacity duration-200">Go</button>', { filePath: 'A.tsx' });
    assert.equal(good.status, 'passed'); assert.equal(good.findings.length, 0);
  });
  it('control pair: ui-taste:motion-over-300ms (duration > 300ms and layout props)', () => {
    for (const cls of ['duration-500', 'duration-700', 'duration-1000']) assert.ok(ruleIds(checkUiSource(`<div className="transition-opacity ${cls}" />`, { filePath: 'M.tsx' })).includes('ui-taste:motion-over-300ms'), cls);
    assert.equal(ruleIds(checkUiSource('.card { transition: opacity 450ms ease; animation: fade 0.5s; }\n@media (prefers-reduced-motion: reduce) { .card { transition: none; animation: none; } }', { filePath: 'm.css' })).filter((id) => id === 'ui-taste:motion-over-300ms').length, 2);
    assert.equal(ruleIds(checkUiSource('.box { transition: width 200ms ease; }\n@keyframes grow { to { height: 200px; } }\n@media (prefers-reduced-motion: reduce) { .box { transition: none; } }', { filePath: 'm.css' })).filter((id) => id === 'ui-taste:motion-over-300ms').length, 2);
    const goodCss = checkUiSource('.box { width: 100%; height: 48px; transition: transform 200ms ease, opacity 300ms ease; }\n@media (prefers-reduced-motion: reduce) { .box { transition: none; } }', { filePath: 'm.css' });
    assert.equal(goodCss.status, 'passed'); assert.equal(goodCss.findings.length, 0);
  });
  it('control pair: ui-taste:focus-outline-removed', () => {
    assert.deepEqual(ruleIds(checkUiSource('<button className="px-3 py-2 outline-none">Save</button>', { filePath: 'F.tsx' })), ['ui-taste:focus-outline-removed']);
    assert.deepEqual(ruleIds(checkUiSource('.btn:focus { outline: none; }', { filePath: 'f.css' })), ['ui-taste:focus-outline-removed']);
    assert.deepEqual(ruleIds(checkUiSource('.btn:focus-visible { outline: 0; }', { filePath: 'f.css' })), ['ui-taste:focus-outline-removed']);
    assert.equal(checkUiSource('<button className="outline-none focus-visible:ring-2 focus-visible:ring-sky-400">Save</button>', { filePath: 'F.tsx' }).status, 'passed');
    assert.equal(checkUiSource('.btn:focus { outline: none; }\n.btn:focus-visible { outline: 2px solid var(--sky); outline-offset: 2px; }', { filePath: 'f.css' }).status, 'passed');
  });
  it('control pair: ui-taste:missing-reduced-motion', () => {
    assert.deepEqual(ruleIds(checkUiSource('@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }', { filePath: 'r.css' })), ['ui-taste:missing-reduced-motion']);
    assert.deepEqual(ruleIds(checkUiSource('<span className="animate-pulse" />', { filePath: 'R.tsx' })), ['ui-taste:missing-reduced-motion']);
    assert.equal(checkUiSource('@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }\n@media (prefers-reduced-motion: reduce) { .fade { animation: none; } }', { filePath: 'r.css' }).status, 'passed');
    assert.equal(checkUiSource('<span className="animate-spin motion-reduce:animate-none" />', { filePath: 'R.tsx' }).status, 'passed');
    assert.equal(checkUiSource('<span className="motion-safe:animate-spin" />', { filePath: 'R.tsx' }).status, 'passed');
  });
  it('control pair: ui-taste:unscoped-hover', () => {
    assert.deepEqual(ruleIds(checkUiSource('.card:hover { transform: translateY(-4px); }', { filePath: 'h.css' })), ['ui-taste:unscoped-hover']);
    assert.deepEqual(ruleIds(checkUiSource('@media (min-width: 640px) { .card:hover { opacity: 0.9; } }', { filePath: 'h.css' })), ['ui-taste:unscoped-hover']);
    assert.equal(checkUiSource('@media (hover: hover) { .card:hover { transform: translateY(-4px); } }', { filePath: 'h.css' }).status, 'passed');
    assert.equal(checkUiSource('<button className="hover:opacity-90 transition-opacity duration-200 focus-visible:ring-2 motion-reduce:transition-none">OK</button>', { filePath: 'H.tsx' }).status, 'passed');
  });
  it('CLI smoke test on temp clean/sloppy dirs, missing target, and real website/app/components', () => {
    const cleanTsx = 'export function Clean() { return <button className="hover:opacity-90 transition-opacity duration-200 focus-visible:ring-2 motion-reduce:transition-none">OK</button>; }\n';
    const sloppyTsx = 'export function Sloppy() { return <button className="transition-all duration-700 outline-none animate-pulse">Bad</button>; }\n';
    const sloppyCss = '.card:hover { opacity: 0.8; }\n.box { transition: width 450ms; }\n';
    withTempDir({ 'Clean.tsx': cleanTsx }, (d) => { const res = runCli(['--json', d]); assert.equal(res.exitCode, 0); assert.equal(res.json.status, 'passed'); assert.equal(res.json.summary.totalFindings, 0); });
    withTempDir({ 'Clean.tsx': cleanTsx, 'Sloppy.tsx': sloppyTsx, 'sloppy.css': sloppyCss }, (d) => {
      const res = runCli(['--json', d]);
      assert.equal(res.exitCode, 1); assert.equal(res.json.status, 'blocked'); assert.equal(res.json.summary.passed, 1); assert.equal(res.json.summary.blocked, 2);
      for (const rule of UI_TASTE_RULES) assert.ok(res.json.summary.byRule[rule.id] >= 1, `missing ${rule.id}`);
    });
    const missing = runCli(['--json', 'does-not-exist-gt-f136']);
    assert.equal(missing.exitCode, 2); assert.equal(missing.json.status, 'not_checked'); assert.equal(missing.json.checked, false);
    const real = runCli(['--json', 'website/app/components']);
    assert.equal(real.json.checked, true); assert.ok(real.json.summary.filesScanned > 20); assert.ok(real.json.summary.totalFindings > 0);
    for (const rule of UI_TASTE_RULES) assert.equal(typeof real.json.summary.byRule[rule.id], 'number');
  });
  it('audit #1 control pair: malformed CSS returns not_checked (css_parse_error), never false passed', () => {
    for (const css of ['.card { color: red;', '.card { color: red; } }', '.card { /* unclosed', '.card { content: "unclosed; }', ".card { content: 'unclosed\n'; }", '.card { background: url(https://example.com/a.png; }']) {
      const r = checkUiSource(css, { filePath: 'broken.css' });
      assert.equal(r.status, 'not_checked', css); assert.equal(r.checked, false, css); assert.equal(r.reason, 'css_parse_error', css); assert.deepEqual(r.findings, []);
    }
    const valid = checkUiSource('.card { content: "ok"; /* valid */ color: red; }', { filePath: 'ok.css' });
    assert.equal(valid.status, 'passed'); assert.equal(valid.checked, true);
    withTempDir({ 'Clean.tsx': '<button className="transition-opacity duration-200">OK</button>', 'broken.css': '.card { color: red;' }, (dir) => { const r = checkUiDirectory(dir); assert.equal(r.status, 'not_checked'); assert.equal(r.summary.notChecked, 1); });
  });
  it('audit #2 control pair: CSS-aware tokenizer handles url(https://...) and url(/bg.png)', () => {
    for (const css of ['.hero { background: url(https://cdn.example.com/bg.png); } .card:hover { opacity: 0.8; }', '.hero { background: url(/bg.png); } .card:hover { opacity: 0.8; }']) assert.deepEqual(ruleIds(checkUiSource(css, { filePath: 'u.css' })), ['ui-taste:unscoped-hover']);
    const good = checkUiSource('@media (hover: hover) { .hero:hover { background: url(https://cdn.example.com/bg.png); } }\n.icon { background: url(/bg.png); content: "transition: all"; }', { filePath: 'u.css' });
    assert.equal(good.status, 'passed'); assert.deepEqual(good.findings, []);
  });
  it('audit #3 control pair: React/TSX inline style motion stops at quote/property boundary and catches >300ms', () => {
    for (const good of ["<div style={{ transition: 'opacity 200ms ease', width: '100%' }} />", "<div style={{ transition: someVar, width: '100%' }} />"]) { const r = checkUiSource(good, { filePath: 'Inline.tsx' }); assert.equal(r.status, 'passed', good); assert.deepEqual(r.findings, []); }
    for (const bad of ["<div style={{ transition: 'opacity 500ms' }} />", '<div style={{ transition: "opacity 0.5s", width: "100%" }} />', "<div style={{ transitionDuration: '450ms', width: '100%' }} />", "<div style={{ transition: 'width 200ms ease', height: '40px' }} />"]) assert.deepEqual(ruleIds(checkUiSource(bad, { filePath: 'Inline.tsx' })), ['ui-taste:motion-over-300ms'], bad);
  });
  it('audit #4 control pair: focus-visible:outline-none, outline-0, ring-0, border-0 cannot bypass', () => {
    for (const cls of ['focus-visible:outline-none', 'focus-visible:outline-0', 'outline-none focus-visible:ring-0', 'outline-none focus-visible:border-0', 'outline-none focus-visible:border-none', 'outline-none focus-visible:ring-0 focus-visible:ring-offset-0']) assert.deepEqual(ruleIds(checkUiSource(`<button className="${cls}">Save</button>`, { filePath: 'Focus.tsx' })), ['ui-taste:focus-outline-removed'], cls);
    for (const cls of ['outline-none focus-visible:ring-2 focus-visible:ring-sky-400', 'outline-none focus-visible:ring', 'focus-visible:outline-none focus-visible:ring-2', 'outline-none focus-visible:outline-2', 'outline-none focus-visible:underline']) assert.equal(checkUiSource(`<button className="${cls}">Save</button>`, { filePath: 'Focus.tsx' }).status, 'passed', cls);
  });
  it('audit #5 control pair: nested CSS/SCSS @media (hover: hover) stays quiet while nested unscoped &:hover blocks', () => {
    for (const fp of ['nested.css', 'nested.scss']) assert.equal(checkUiSource('.card { color: red; @media (hover: hover) { &:hover { color: blue; } } }', { filePath: fp }).status, 'passed', fp);
    for (const bad of ['.card { color: red; &:hover { color: blue; } }', '.card { color: red; @media (min-width: 640px) { &:hover { color: blue; } } }', '.card { color: red; @media (hover: hover) { &:hover { color: blue; } } &:hover { color: green; } }']) assert.deepEqual(ruleIds(checkUiSource(bad, { filePath: 'nested.scss' })), ['ui-taste:unscoped-hover'], bad);
  });
  it('audit #6 control pair: checkUiSource handles null and non-object options safely', () => {
    assert.deepEqual(ruleIds(checkUiSource('<button className="transition-all">Go</button>', null)), ['ui-taste:no-transition-all']);
    assert.equal(checkUiSource('<button className="transition-opacity duration-200">Go</button>', null).status, 'passed');
    for (const [src, opts] of [[null, null], [123, 'bad-opts']]) { const r = checkUiSource(src, opts); assert.equal(r.status, 'not_checked'); assert.equal(r.checked, false); assert.equal(r.reason, 'source_not_string'); }
  });
  it('audit #7 control pair: string-aware JSX comment stripping never blanks code between glob strings', () => {
    assert.deepEqual(ruleIds(checkUiSource('const a = "src/**/*.tsx";\nexport function Bad() { return <button className="transition-all">Go</button>; }\nconst b = "lib/**/*.css";\n', { filePath: 'Globs.tsx' })), ['ui-taste:no-transition-all']);
    assert.deepEqual(ruleIds(checkUiSource("const a = 'src/**/*.tsx';\nexport function Bad() { return <button className=\"outline-none\">Go</button>; }\nconst b = 'lib/**/*.css';\n", { filePath: 'Globs.tsx' })), ['ui-taste:focus-outline-removed']);
    assert.deepEqual(ruleIds(checkUiSource('const a = `src/**/*.tsx`;\nexport function Bad() { return <button className="duration-700">Go</button>; }\nconst b = `lib/**/*.css`;\n', { filePath: 'Globs.tsx' })), ['ui-taste:motion-over-300ms']);
    const good = checkUiSource('const a = "src/**/*.tsx";\n/* <button className="transition-all">Commented</button> */\n// <button className="outline-none">Also commented</button>\nexport function Good() { return <button className="transition-opacity duration-200">Go</button>; }\nconst b = "lib/**/*.css";\n', { filePath: 'Globs.tsx' });
    assert.equal(good.status, 'passed'); assert.deepEqual(good.findings, []);
  });
});
