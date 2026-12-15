'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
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
        'export default () => (<>',
        '<p>Achieves <span>98.5%</span> precision and precision = 99.1% and precision ≥ 97%.</p>',
        '<p>Guaranteed ≤0.5% FPs and 0.0% false positive rate.</p>',
        '<p>Catches 9 of 10 recall benchmarks and 0 of 1415 Java cases.</p>',
        '<p>\n  98.5%\n  precision\n</p>',
        '</>);',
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
        ['website/app/marketing/page.tsx', 2, RULES.HAND_TYPED_PRECISION_PCT],
        ['website/app/marketing/page.tsx', 2, RULES.HAND_TYPED_PRECISION_PCT],
        ['website/app/marketing/page.tsx', 2, RULES.HAND_TYPED_PRECISION_PCT],
        ['website/app/marketing/page.tsx', 3, RULES.HAND_TYPED_FP_RATE],
        ['website/app/marketing/page.tsx', 3, RULES.HAND_TYPED_FP_RATE],
        ['website/app/marketing/page.tsx', 4, RULES.HAND_TYPED_RECALL_RATIO],
        ['website/app/marketing/page.tsx', 4, RULES.HAND_TYPED_RECALL_RATIO],
        ['website/app/marketing/page.tsx', 6, RULES.HAND_TYPED_PRECISION_PCT],
      ]);
      const cli = runCli('--root', dir, '--json');
      assert.equal(cli.status, 1);
      assert.equal(JSON.parse(cli.stdout).findings.length, 12);
    });
  });

  it('BYPASS RESISTANCE: allowlist does not mask 2nd violation; trailing/invalid dated records stay flagged', () => {
    const src = [
      'import ruleStanding from "../data/rule-standing.json";',
      'export const Banner = () => (<><p>{ruleStanding.counts.proven} rules with 99.1% precision and 0 of 1,415</p>',
      '<p>Guaranteed 99.9% precision</p>{/* snapshot 2026-01-01 */}',
      '{/* precision-copy-dated: 2099-99-99 */}',
      '<p>Invalid date 98.5% precision</p>',
      '<p>Snapshot 2099-99-99 measured on corpus: 9 of 9 recall.</p></>);',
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

  it('AST TSX STRIPPER & ROUND-2 REGRESSIONS: preserves globs/arrow-regexes/URLs; strips JSX/JS comments losslessly', () => {
    const tricky = [
      'import { resolvePrecisionStanding } from "../lib/public-precision-page-data";',
      'const re1 = /foo\\/*bar/; const re2 = () => /^https?:\\/\\//i;',
      '// Showing 5 of 68 findings (comment)\n/* 98.5% precision in block comment */',
      'export const Demo = () => (<div style={{ width: "100%" }}><p>GateTest\'s docs at https://github.com/owner/repo {/* 99.9% precision */}</p>',
      '<p>See https://example.com for 98.5% precision claim</p>',
      '{/* precision-copy-dated: 2026-11-25 */}\n<p>Java benchmark: 0 of 1415 findings.</p>',
      '<p>Snapshot 2026-11-25 measured on corpus: 9 of 9 recall.</p></div>);',
    ].join('\n');
    const stripped = stripTsxComments(tricky);
    assert.ok(stripped.includes('https://github.com/owner/repo') && stripped.includes('/foo\\/*bar/') && stripped.includes('/^https?:\\/\\//i'));
    assert.ok(!stripped.includes('99.9% precision'));
    assert.deepEqual(scanSource('website/app/demo.tsx', tricky).findings.map((f) => [f.line, f.match]), [[6, '98.5% precision']]);
    // Round-2 regressions: JSX glob `/**`, arrow regex `/foo\/*bar/`, JSX path + comment
    assert.deepEqual(scanSource('website/app/r2a.tsx', 'export const A = () => <><td>path/glob/**</td><p>Guaranteed 99.9% precision</p></>;\n').findings.map((f) => f.match), ['99.9% precision']);
    assert.deepEqual(scanSource('website/app/r2b.tsx', 'const fn = () => /foo\\/*bar/;\nexport const X = () => <p>99.9% precision</p>;\n').findings.map((f) => f.match), ['99.9% precision']);
    assert.deepEqual(scanSource('website/app/r2c.tsx', 'export const C = () => <p>Path: /dashboard {/* 99.9% precision */}</p>;\n').findings, []);
    // Real repo files: zero corruption on configuration (lines 114-173) and feedback:50, and planted copy at line 141 fires
    const cfgRaw = fs.readFileSync(path.join(REPO_ROOT, 'website/app/docs/configuration/page.tsx'), 'utf8');
    const cfgLines = cfgRaw.split('\n'), cfgStripped = stripTsxComments(cfgRaw).split('\n');
    for (let ln = 114; ln <= 173; ln += 1) assert.equal(cfgStripped[ln - 1], cfgLines[ln - 1], `configuration:${ln} corrupted`);
    const planted = cfgLines.slice();
    planted[140] = `${planted[140]} Guaranteed 99.9% precision.`;
    assert.ok(scanSource('website/app/docs/configuration/page.tsx', planted.join('\n')).findings.some((f) => f.line === 141));
    for (const [f, ln] of [['website/app/admin/feedback/page.tsx', 50], ['website/app/dashboard/intelligence/page.tsx', 194], ['website/app/scan/url/page.tsx', 132]]) {
      const raw = fs.readFileSync(path.join(REPO_ROOT, f), 'utf8');
      assert.equal(stripTsxComments(raw).split('\n')[ln - 1], raw.split('\n')[ln - 1], `${f}:${ln} corrupted`);
    }
  });

  it('REDOS RESISTANCE: 100KB adversarial whitespace scales linearly across all patterns', async () => {
    const makePayload = (spaces) => `<p>precision ${' '.repeat(spaces)}99.9% false positive rate ${' '.repeat(spaces)}0.0%</p>\n`;
    const runScan = (payload) => {
      for (const p of PATTERNS) { p.regex.lastIndex = 0; p.regex.exec(payload); }
      return scanSource('website/app/adv.tsx', payload);
    };
    const res = runScan(makePayload(100000));
    assert.ok(res.findings.length >= 1, 'expected adversarial payload to still be scanned cleanly');
    await assertGrowsLinearly(assert, 'precision-copy-guard 100KB whitespace', (spaces) => {
      const payload = makePayload(spaces);
      return () => runScan(payload);
    }, { sizes: [12500, 100000], maxEscalation: 1 });
  });

  it('THREE-STATE HONESTY: invalid CLI args, unparseable TSX, missing parser, empty/missing root, EACCES, and symlinks return exit 2 NOT CHECKED', () => {
    assert.deepEqual([scanPrecisionCopy('').status, scanPrecisionCopy('').exitCode], ['NOT CHECKED', 2]);
    withTempRepo({ 'website/app/broken.tsx': 'export default function Broken( { return <p>99.9% precision</p>;\n' }, (dir) => {
      const rBad = scanPrecisionCopy(dir);
      assert.deepEqual([rBad.status, rBad.exitCode], ['NOT CHECKED', 2]);
      assert.ok(rBad.unreadableFiles.some((u) => u.path === 'website/app/broken.tsx' && u.error.startsWith('parse_failed:')));
    });
    withTempRepo({ 'website/app/ok.tsx': 'export default () => <p>ok</p>;\n' }, (dir) => {
      const rNoParser = scanPrecisionCopy(dir, { babelParser: null });
      assert.deepEqual([rNoParser.status, rNoParser.exitCode], ['NOT CHECKED', 2]);
      assert.ok(rNoParser.unreadableFiles.some((u) => u.error.startsWith('babel_parser_unavailable:')));
    });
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

  it('CI WIRING: merge-gate workflow and package.json run check-precision-copy.js fail-closed', () => {
    const ciPath = path.join(REPO_ROOT, '.gluecron', 'workflows', 'ci.yml'); // retired-ok: compatibility workflow directory
    const ciYml = fs.readFileSync(ciPath, 'utf8');
    const laneLine = ciYml.split('\n').find((l) => l.includes('precision-copy='));
    assert.ok(laneLine, 'expected --lane precision-copy in merge-gate ci.yml');
    assert.ok(laneLine.includes('node scripts/ops/check-precision-copy.js'), 'lane must execute check-precision-copy.js');
    assert.ok(!/\|\|\s*true\b/.test(laneLine), 'precision-copy lane must stay fail-closed (no || true)');
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['check:precision-copy'], 'node scripts/ops/check-precision-copy.js');
  });
});
