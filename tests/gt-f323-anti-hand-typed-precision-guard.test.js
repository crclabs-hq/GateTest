'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { RULES, scanSource, scanPrecisionCopy } = require('../src/core/precision-copy-guard');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'ops', 'check-precision-copy.js');

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f323-guard-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const runCli = (...args) => spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', cwd: REPO_ROOT });

describe('GT-F.323 anti-hand-typed precision/recall figure guard', () => {
  it('POSITIVE CONTROL: flags hand-typed precision, FP rate, and recall ratios with exact file:line and ruleId', () => {
    withTempRepo({
      'website/app/marketing/page.tsx': [
        'import React from "react";',
        'export default function Page() {',
        '  return (',
        '    <main>',
        '      <p>Achieves 98.5% precision on production code.</p>',
        '      <p>Guaranteed 0.0% false positive rate everywhere.</p>',
        '      <p>Catches 9 of 10 recall benchmarks and 0 of 1415 Java cases.</p>',
        '    </main>',
        '  );',
        '}',
      ].join('\n'),
      'packages/cli/README.md': [
        '# GateTest CLI',
        'Ships with <5% FP out of the box.',
        'Recall of 9 of 10 on planted security bugs.',
      ].join('\n'),
    }, (dir) => {
      const res = scanPrecisionCopy(dir);
      assert.equal(res.status, 'BLOCKED');
      assert.equal(res.exitCode, 1);
      assert.equal(res.scannedFiles, 2);
      assert.deepEqual(
        res.findings.map((f) => [f.file, f.line, f.ruleId]),
        [
          ['packages/cli/README.md', 2, RULES.HAND_TYPED_FP_RATE],
          ['packages/cli/README.md', 3, RULES.HAND_TYPED_RECALL_RATIO],
          ['website/app/marketing/page.tsx', 5, RULES.HAND_TYPED_PRECISION_PCT],
          ['website/app/marketing/page.tsx', 6, RULES.HAND_TYPED_FP_RATE],
          ['website/app/marketing/page.tsx', 7, RULES.HAND_TYPED_RECALL_RATIO],
        ],
      );
      const cli = runCli('--root', dir, '--json');
      assert.equal(cli.status, 1);
      assert.equal(JSON.parse(cli.stdout).findings.length, 5);
    });
  });

  it('POSITIVE CONTROL: importing generated JSON does not excuse a hand-typed literal in the same file', () => {
    const src = [
      'import ruleStanding from "../data/rule-standing.json";',
      'export const Banner = () => <p>{ruleStanding.counts.proven} rules with 99.1% precision and 0 of 1,415</p>;',
    ].join('\n');
    const res = scanSource('website/app/banner.tsx', src);
    assert.equal(res.usesGeneratedImport, true);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].line, 2);
    assert.equal(res.findings[0].ruleId, RULES.HAND_TYPED_PRECISION_PCT);
  });

  it('NEGATIVE CONTROL: generated imports, JSX expressions, UI percentages, comments, and dated records stay quiet', () => {
    withTempRepo({
      'website/app/precision/Demo.tsx': [
        'import { resolvePrecisionStanding } from "../lib/public-precision-page-data";',
        'import stats from "../data/site-stats.json";',
        'import standing from "../data/rule-standing.json";',
        '// Showing 5 of 68 findings (comment is ignored, not rendered copy)',
        '/* 98.5% precision in block comment is ignored */',
        'export function Demo() {',
        '  const v = resolvePrecisionStanding(null, standing);',
        '  return (',
        '    <div style={{ width: "100%", opacity: "50%" }} className="w-[100%]">',
        '      <p>It\'s rendered dynamically: {v.counts?.overallPrecision}% precision ({stats.modules.total} modules)</p>',
        '      {/* precision-copy-dated: 2026-11-25 */}',
        '      <p>Java benchmark: 0 of 1415 findings.</p>',
        '      <p>Snapshot 2026-11-25 measured on corpus: 9 of 9 recall.</p>',
        '    </div>',
        '  );',
        '}',
      ].join('\n'),
      'website/app/legal/privacy/page.tsx': 'export default function Legal() { return <p>99.9% precision</p>; }\n',
      'packages/mcp-server/README.md': [
        '# GateTest MCP Server',
        'Runs locally with 100% zero-egress execution and 50% opacity preview cards.',
        '<!-- precision-copy-dated: 2026-11-25 -->',
        'Historical corpus record: 0.0% false positive rate on clean OSS snapshot.',
      ].join('\n'),
    }, (dir) => {
      const res = scanPrecisionCopy(dir);
      assert.equal(res.status, 'PASSED');
      assert.equal(res.exitCode, 0);
      assert.equal(res.scannedFiles, 2);
      assert.equal(res.generatedImportFiles, 1);
      assert.deepEqual(res.findings, []);
      const cli = runCli('--root', dir, '--json');
      assert.equal(cli.status, 0);
      assert.equal(JSON.parse(cli.stdout).status, 'PASSED');
    });
  });

  it('THREE-STATE HONESTY: missing root, empty root, or unreadable target returns NOT CHECKED (exit 2)', () => {
    const missing = path.join(os.tmpdir(), `gt-f323-missing-${Date.now()}-${process.pid}`);
    const rMissing = scanPrecisionCopy(missing);
    assert.equal(rMissing.status, 'NOT CHECKED');
    assert.equal(rMissing.exitCode, 2);
    assert.equal(rMissing.unreadableFiles.length, 1);

    const cliMissing = runCli('--root', missing, '--json');
    assert.equal(cliMissing.status, 2);
    assert.equal(JSON.parse(cliMissing.stdout).status, 'NOT CHECKED');

    withTempRepo({ 'README.md': '# unrelated root\n' }, (emptyDir) => {
      const rEmpty = scanPrecisionCopy(emptyDir);
      assert.equal(rEmpty.status, 'NOT CHECKED');
      assert.equal(rEmpty.exitCode, 2);
      assert.equal(rEmpty.scannedFiles, 0);
    });

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      withTempRepo({ 'website/app/locked.tsx': 'export default function Locked() { return null; }\n' }, (dir) => {
        const lockedPath = path.join(dir, 'website/app/locked.tsx');
        fs.chmodSync(lockedPath, 0o000);
        try {
          const rLocked = scanPrecisionCopy(dir);
          assert.equal(rLocked.status, 'NOT CHECKED');
          assert.equal(rLocked.exitCode, 2);
          assert.equal(rLocked.unreadableFiles[0].path, 'website/app/locked.tsx');
        } finally {
          fs.chmodSync(lockedPath, 0o644);
        }
      });
    }
  });

  it('REAL-REPO SWEEP: check-precision-copy.js scans all shipped website TSX and package READMEs cleanly', () => {
    const cli = runCli('--json');
    assert.equal(cli.status, 0, `expected exit 0, got ${cli.status}\nstdout: ${cli.stdout}\nstderr: ${cli.stderr}`);
    const report = JSON.parse(cli.stdout);
    assert.equal(report.status, 'PASSED');
    assert.ok(report.scannedFiles >= 300, `anti-vacuity: expected >=300 shipped files, got ${report.scannedFiles}`);
    assert.ok(report.generatedImportFiles >= 10, `anti-vacuity: expected >=10 generated-import files, got ${report.generatedImportFiles}`);
    assert.deepEqual(report.unreadableFiles, []);
    assert.deepEqual(report.findings, []);
  });
});
