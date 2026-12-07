'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { spawnSync } = require('child_process');
const { RULES, PATTERNS, stripTsxComments, scanSource, scanPrecisionCopy } = require('../src/core/precision-copy-guard');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'ops', 'check-precision-copy.js');
const runCli = (...args) => spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', cwd: REPO_ROOT });

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f323-guard-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('GT-F.323 anti-hand-typed precision/recall figure guard', () => {
  it('POSITIVE CONTROL: flags hand-typed precision/FP/recall, Markdown/JSX inline/multiline, and operators', () => {
    withTempRepo({
      'website/app/marketing/page.tsx': [
        '<p>Achieves <span>98.5%</span> precision and precision = 99.1% and precision ≥ 97%.</p>',
        '<p>Guaranteed ≤0.5% FPs and 0.0% false positive rate.</p>',
        '<p>Catches 9 of 10 recall benchmarks and 0 of 1415 Java cases.</p>',
        '<p>\n  98.5%\n  precision\n</p>',
      ].join('\n'),
      'packages/cli/README.md': 'Ships **98.5%** precision with `0.0%` false positives and <5% FPs.\nRecall of 9 of 10 on planted bugs.\n',
      'website/app/legal/privacy/page.tsx': 'export default () => <p>99.9% precision</p>;\n',
    }, (dir) => {
      const res = scanPrecisionCopy(dir);
      assert.equal(res.status, 'BLOCKED');
      assert.equal(res.exitCode, 1);
      assert.equal(res.scannedFiles, 2);
      assert.deepEqual(res.findings.map((f) => [f.file, f.line, f.ruleId]), [
        ['packages/cli/README.md', 1, RULES.HAND_TYPED_PRECISION_PCT],
        ['packages/cli/README.md', 1, RULES.HAND_TYPED_FP_RATE],
        ['packages/cli/README.md', 1, RULES.HAND_TYPED_FP_RATE],
        ['packages/cli/README.md', 2, RULES.HAND_TYPED_RECALL_RATIO],
        ['website/app/marketing/page.tsx', 1, RULES.HAND_TYPED_PRECISION_PCT],
        ['website/app/marketing/page.tsx', 1, RULES.HAND_TYPED_PRECISION_PCT],
        ['website/app/marketing/page.tsx', 1, RULES.HAND_TYPED_PRECISION_PCT],
        ['website/app/marketing/page.tsx', 2, RULES.HAND_TYPED_FP_RATE],
        ['website/app/marketing/page.tsx', 2, RULES.HAND_TYPED_FP_RATE],
        ['website/app/marketing/page.tsx', 3, RULES.HAND_TYPED_RECALL_RATIO],
        ['website/app/marketing/page.tsx', 3, RULES.HAND_TYPED_RECALL_RATIO],
        ['website/app/marketing/page.tsx', 5, RULES.HAND_TYPED_PRECISION_PCT],
      ]);
      const cli = runCli('--root', dir, '--json');
      assert.equal(cli.status, 1);
      assert.equal(JSON.parse(cli.stdout).findings.length, 12);
    });
  });

  it('BYPASS RESISTANCE: allowlist does not mask 2nd violation; trailing/invalid dated records stay flagged', () => {
    const src = [
      'import ruleStanding from "../data/rule-standing.json";',
      'export const Banner = () => <p>{ruleStanding.counts.proven} rules with 99.1% precision and 0 of 1,415</p>;',
      '<p>Guaranteed 99.9% precision</p> // snapshot 2026-01-01',
      '{/* precision-copy-dated: 2099-99-99 */}',
      '<p>Invalid date 98.5% precision</p>',
      '<p>Snapshot 2099-99-99 measured on corpus: 9 of 9 recall.</p>',
    ].join('\n');
    const res = scanSource('website/app/banner.tsx', src, {
      allowlist: [{ file: 'website/app/banner.tsx', line: 2, pattern: '99.1% precision' }],
    });
    assert.equal(res.usesGeneratedImport, true);
    assert.equal(res.allowlistedCount, 1);
    assert.deepEqual(res.findings.map((f) => [f.line, f.ruleId]), [
      [2, RULES.HAND_TYPED_RECALL_RATIO], [3, RULES.HAND_TYPED_PRECISION_PCT],
      [5, RULES.HAND_TYPED_PRECISION_PCT], [6, RULES.HAND_TYPED_RECALL_RATIO],
    ]);
  });

  it('TSX STRIPPER & NEGATIVE CONTROL: preserves https://, regex /*, apostrophes; ignores comments/dated records', () => {
    const tricky = [
      'import { resolvePrecisionStanding } from "../lib/public-precision-page-data";',
      'const re1 = /foo\\/*bar/; const re2 = /^[a-z][a-z0-9+.-]*:\\/\\//i;',
      '// Showing 5 of 68 findings (comment)\n/* 98.5% precision in block comment */',
      '<div style={{ width: "100%" }}><p>GateTest\'s docs at https://github.com/owner/repo {/* 99.9% precision */}</p>',
      '<p>See https://example.com for 98.5% precision claim</p>',
      '{/* precision-copy-dated: 2026-11-25 */}\n<p>Java benchmark: 0 of 1415 findings.</p>',
      '<p>Snapshot 2026-11-25 measured on corpus: 9 of 9 recall.</p></div>',
    ].join('\n');
    const stripped = stripTsxComments(tricky);
    assert.ok(stripped.includes('https://github.com/owner/repo') && stripped.includes('/foo\\/*bar/'));
    assert.ok(!stripped.includes('99.9% precision'));
    assert.deepEqual(scanSource('website/app/demo.tsx', tricky).findings.map((f) => [f.line, f.match]), [[6, '98.5% precision']]);
    for (const [f, ln] of [['website/app/dashboard/intelligence/page.tsx', 194], ['website/app/scan/url/page.tsx', 132]]) {
      const raw = fs.readFileSync(path.join(REPO_ROOT, f), 'utf8');
      assert.equal(stripTsxComments(raw).split('\n')[ln - 1], raw.split('\n')[ln - 1], `${f}:${ln} corrupted`);
    }
  });

  it('REDOS RESISTANCE: 100KB adversarial whitespace completes in < 50ms across all patterns', () => {
    const payload = `precision ${' '.repeat(100000)}99.9% false positive rate ${' '.repeat(100000)}0.0%`;
    const t0 = performance.now();
    for (const p of PATTERNS) { p.regex.lastIndex = 0; p.regex.exec(payload); }
    scanSource('website/app/adv.tsx', payload);
    const ms = performance.now() - t0;
    assert.ok(ms < 50, `expected < 50ms on 100KB adversarial input, got ${ms.toFixed(2)}ms`);
  });

  it('THREE-STATE HONESTY: invalid CLI args, empty/missing root, EACCES dirs/files, and symlinks return exit 2 NOT CHECKED', () => {
    assert.deepEqual([scanPrecisionCopy('').status, scanPrecisionCopy('').exitCode], ['NOT CHECKED', 2]);
    for (const args of [['--root=', '--json'], ['--root', '', '--json'], ['--root', '--json']]) {
      const cli = runCli(...args);
      assert.equal(cli.status, 2, `args ${args.join(' ')}`);
      assert.equal(JSON.parse(cli.stdout).status, 'NOT CHECKED');
    }
    assert.equal(scanPrecisionCopy(path.join(os.tmpdir(), `gt-f323-missing-${Date.now()}-${process.pid}`)).exitCode, 2);
    withTempRepo({ 'README.md': '# empty\n' }, (d) => assert.equal(scanPrecisionCopy(d).exitCode, 2));
    withTempRepo({ 'website/app/ok.tsx': 'export default () => null;\n' }, (dir) => {
      fs.symlinkSync(path.join(dir, 'website/app/ok.tsx'), path.join(dir, 'website/app/live-link.tsx'));
      fs.symlinkSync('/nonexistent-gt-f323-target', path.join(dir, 'website/app/dangling-link.tsx'));
      const rSym = scanPrecisionCopy(dir);
      assert.deepEqual([rSym.status, rSym.exitCode], ['NOT CHECKED', 2]);
      assert.ok(rSym.unreadableFiles.some((u) => u.path === 'website/app/live-link.tsx' && u.error === 'symlink_refused'));
      assert.ok(rSym.unreadableFiles.some((u) => u.path === 'website/app/dangling-link.tsx' && u.error === 'symlink_refused'));
    });
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      withTempRepo({ 'packages/pkg-locked/README.md': '# locked\n', 'website/app/ok.tsx': 'export default () => null;\n' }, (dir) => {
        const pkgDir = path.join(dir, 'packages/pkg-locked');
        fs.chmodSync(pkgDir, 0o000);
        try {
          const rLocked = scanPrecisionCopy(dir);
          assert.deepEqual([rLocked.status, rLocked.exitCode], ['NOT CHECKED', 2]);
          assert.ok(rLocked.unreadableFiles.some((u) => u.path === 'packages/pkg-locked/README.md'));
        } finally { fs.chmodSync(pkgDir, 0o755); }
      });
    }
  });

  it('REAL-REPO SWEEP: check-precision-copy.js scans all shipped website TSX and package READMEs cleanly', () => {
    const cli = runCli('--json');
    assert.equal(cli.status, 0, `expected exit 0, got ${cli.status}\nstdout: ${cli.stdout}\nstderr: ${cli.stderr}`);
    const report = JSON.parse(cli.stdout);
    assert.equal(report.status, 'PASSED');
    assert.ok(report.scannedFiles >= 300 && report.generatedImportFiles >= 10);
    assert.deepEqual(report.unreadableFiles, []);
    assert.deepEqual(report.findings, []);
  });
});
